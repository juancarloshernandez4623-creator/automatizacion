import { generateText, stepCountIs, type ModelMessage } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json, Tables } from "@/lib/database.types";
import type { AgentConfigFormValues, BusinessHours, BusinessInfo, BusinessType, Service } from "@/lib/types";
import { DEFAULT_PRESCRIBED_TREATMENT_MINUTES } from "./tools/resolve-service";
import { buildSystemPrompt, type ContactAppointment } from "./build-system-prompt";
import { loadConversationHistory } from "./message-history";
import { buildAgentTools } from "./tools";
import { toWhatsAppFormatting } from "@/lib/whatsapp/format-text";
import {
  DEFAULT_BUSINESS_HOURS,
  DEFAULT_BUSINESS_INFO,
  DEFAULT_HANDOFF_MESSAGE,
  DEFAULT_SERVICES,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_TONE,
  defaultServicesFor,
  fallbackAssessmentFor,
} from "./default-templates";

/**
 * Si la clinica tiene tratamientos que requieren valoracion previa pero no
 * configuro ningun servicio de valoracion, se anade uno por defecto del
 * sector (dental: "primera visita / valoración"; estetica: "primera
 * consulta / valoración").
 */
function withAssessmentFallback(rawServices: Json, businessType: BusinessType): Service[] {
  const services = (rawServices as unknown as Service[]) ?? [];
  const needsAssessment = services.some((s) => s.booking === "after_assessment");
  const hasAssessment = services.some((s) => s.booking === "assessment");
  return needsAssessment && !hasAssessment ? [fallbackAssessmentFor(businessType), ...services] : services;
}

export type RunAgentResult = {
  replyText: string;
  handoffTriggered: boolean;
};

type AgentConfigRow = Tables<"agent_configs">;

function agentConfigRowFromOverride(
  organizationId: string,
  override: AgentConfigFormValues,
): AgentConfigRow {
  return {
    organization_id: organizationId,
    system_prompt: override.systemPrompt,
    tone: override.tone,
    business_info: override.businessInfo as unknown as Json,
    services: override.services as unknown as Json,
    business_hours: override.businessHours as unknown as Json,
    handoff_message: override.handoffMessage,
    updated_at: new Date().toISOString(),
  };
}

function defaultAgentConfigRow(organizationId: string, businessType: BusinessType): AgentConfigRow {
  return {
    organization_id: organizationId,
    system_prompt: DEFAULT_SYSTEM_PROMPT,
    tone: DEFAULT_TONE,
    business_info: DEFAULT_BUSINESS_INFO as unknown as Json,
    services: (businessType === "dental" ? DEFAULT_SERVICES : defaultServicesFor(businessType)) as unknown as Json,
    business_hours: DEFAULT_BUSINESS_HOURS as unknown as Json,
    handoff_message: DEFAULT_HANDOFF_MESSAGE,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Corre el loop de tool-use del agente para una conversacion y devuelve el
 * texto de respuesta final. No envia el mensaje por WhatsApp ni lo persiste
 * -- eso lo hace el caller (el webhook, o el route de sandbox).
 */
export async function runAgent({
  admin,
  organizationId,
  conversationId,
  contactId,
  contactPhone,
  sandbox = false,
  historyOverride,
  agentConfigOverride,
}: {
  admin: SupabaseClient<Database>;
  organizationId: string;
  conversationId: string;
  contactId: string;
  contactPhone: string;
  /** true desde /api/agent/sandbox: las tools con efectos secundarios simulan el resultado. */
  sandbox?: boolean;
  /** Historial ya construido (usado por el sandbox, que no persiste mensajes en BD). */
  historyOverride?: ModelMessage[];
  /**
   * Valores de agent_configs a usar en vez de leerlos de la BD -- el
   * sandbox de /personalizacion los pasa directo desde el formulario en
   * pantalla para poder probar cambios antes de guardarlos.
   */
  agentConfigOverride?: AgentConfigFormValues;
}): Promise<RunAgentResult> {
  // business_type puede no existir aun si la migracion 0018 no se ha
  // aplicado: en ese caso se repite la consulta sin ella y el negocio se
  // trata como dental (el comportamiento de siempre).
  let org: { name: string; timezone: string; business_type?: BusinessType } | null = null;
  {
    const withType = await admin
      .from("organizations")
      .select("name, timezone, business_type")
      .eq("id", organizationId)
      .single();
    if (!withType.error) {
      org = withType.data;
    } else {
      const basic = await admin.from("organizations").select("name, timezone").eq("id", organizationId).single();
      org = basic.data;
    }
  }
  const businessType: BusinessType = org?.business_type === "aesthetic" ? "aesthetic" : "dental";

  // Mismo patron que organizationName justo abajo: si el sandbox manda un
  // override, gana sobre el de BD, para que el chat de prueba calcule
  // disponibilidad con la zona horaria que se esta editando en pantalla
  // (aun sin guardar), no con la ya guardada.
  const organizationTimezone = agentConfigOverride?.timezone ?? org?.timezone ?? "America/Mexico_City";
  const organizationName = agentConfigOverride?.organizationName ?? org?.name ?? "tu negocio";

  let agentConfig: AgentConfigRow;
  if (agentConfigOverride) {
    agentConfig = agentConfigRowFromOverride(organizationId, agentConfigOverride);
  } else {
    const { data: row } = await admin
      .from("agent_configs")
      .select("*")
      .eq("organization_id", organizationId)
      .maybeSingle();
    agentConfig = row ?? defaultAgentConfigRow(organizationId, businessType);
  }

  // Citas confirmadas y futuras de este cliente: el historial es solo texto
  // y no conserva las tool-calls de turnos anteriores, asi que esta es la
  // unica forma de que el agente sepa que ya reservo (ver
  // buildSystemPrompt). En el sandbox no hay citas reales que leer.
  let contactAppointments: ContactAppointment[] | undefined;
  if (!sandbox) {
    const upcoming = (columns: string) =>
      admin
        .from("appointments")
        .select(columns)
        .eq("organization_id", organizationId)
        .eq("contact_id", contactId)
        .eq("status", "confirmed")
        .gte("starts_at", new Date().toISOString())
        .order("starts_at", { ascending: true })
        .limit(5);

    const withAttendance = await upcoming("id, service, starts_at, full_name, attendance_confirmed_at");
    if (!withAttendance.error) {
      contactAppointments = (withAttendance.data ?? []) as unknown as ContactAppointment[];
    } else {
      // Columna aun inexistente (migracion 0017 sin aplicar): nunca dejar al
      // agente sin saber que citas tiene el cliente por eso.
      const basic = await upcoming("id, service, starts_at, full_name");
      contactAppointments = ((basic.data ?? []) as unknown as Omit<ContactAppointment, "attendance_confirmed_at">[]).map(
        (a) => ({ ...a, attendance_confirmed_at: null }),
      );
    }
  }

  // Si la clinica marco tratamientos como "requiere diagnostico previo" pero
  // no configuro ningun servicio de valoracion, se anade uno por defecto:
  // el agente siempre tiene que poder reservar algo cuando el paciente tiene
  // una molestia (antes, en ese caso, pasaba la conversacion a un humano).
  agentConfig = { ...agentConfig, services: withAssessmentFallback(agentConfig.services, businessType) as unknown as Json };

  const systemPrompt = buildSystemPrompt({
    agentConfig,
    organizationTimezone,
    organizationName,
    contactAppointments,
    businessType,
  });

  const history = historyOverride ?? (await loadConversationHistory(admin, conversationId));

  const handoffState: { triggered: boolean; reason?: string } = { triggered: false };

  const tools = buildAgentTools({
    admin,
    organizationId,
    organizationTimezone,
    // Los cast pasan por `unknown` a proposito: business_info/services/
    // business_hours son columnas jsonb tipadas genericamente como Json a
    // nivel de BD (ver lib/database.types.ts); esta es la frontera donde se
    // afirma su forma real de aplicacion.
    services: agentConfig.services as unknown as Service[],
    prescribedTreatmentMinutes:
      (agentConfig.business_info as unknown as BusinessInfo | null)?.prescribed_treatment_minutes ??
      DEFAULT_PRESCRIBED_TREATMENT_MINUTES,
    businessHours: agentConfig.business_hours as unknown as BusinessHours,
    conversationId,
    contactId,
    contactPhone,
    sandbox,
    handoffState,
    businessType,
  });

  const result = await generateText({
    model: anthropic("claude-sonnet-4-6"),
    system: systemPrompt,
    messages: history,
    tools,
    stopWhen: stepCountIs(8),
    temperature: 0.3,
  });

  const replyText = handoffState.triggered
    ? agentConfig.handoff_message
    : toWhatsAppFormatting(result.text) || "Disculpa, ¿me lo puedes repetir de otra forma?";

  return { replyText, handoffTriggered: handoffState.triggered };
}
