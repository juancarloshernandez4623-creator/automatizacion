/**
 * El modelo a veces escribe en Markdown (**negrita**, ## titulos), pero
 * WhatsApp usa su propio formato: *negrita* con UN asterisco. Con doble
 * asterisco WhatsApp muestra los asteriscos sobrantes al paciente
 * ("*Ramil Medicina Estética*"), lo que se ve descuidado.
 */
export function toWhatsAppFormatting(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gs, "*$1*")
    .replace(/__(.+?)__/gs, "_$1_")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
}
