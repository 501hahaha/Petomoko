let openClawIconSequence = 0;
// Official Hermes Agent site icon; rendered as an image so the detailed mark does not depend on an installed font.
// Source: https://hermes-agent.nousresearch.com/icon.png
const hermesIconUrl = new URL("../../assets/agent-icons/hermes.png", import.meta.url).href;

function escapeIconFallback(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function ccsSvg(iconKey: string, viewBox: string, body: string): string {
  return `<svg class="agent-brand-icon agent-brand-icon--${iconKey}" viewBox="${viewBox}" focusable="false" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
}

/**
 * Brand marks copied from CC Switch's bundled icon registry.
 * The renderer is keyed by iconKey so discovery and configured cards share
 * exactly the same brand mapping.
 */
export function renderAgentBrandIcon(iconKey: string, fallback = "A"): string {
  const icon = (iconKey || "custom").toLowerCase();
  if (icon === "claude") {
    return ccsSvg("claude", "0 0 24 24", `<title>Claude</title><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="currentColor" fill-rule="nonzero"></path>`);
  }
  if (icon === "codex") {
    return ccsSvg("codex", "0 0 24 24", `<title>OpenAI</title><path d="M21.55 10.004a5.416 5.416 0 00-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0010.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 001.76 7.496a5.487 5.487 0 00.691 6.5 5.416 5.416 0 00.477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0013.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 003.715-2.66 5.488 5.488 0 00-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 01-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 00.364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 01-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 01-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 015.198 6.41l-.002.151v5.06a.711.711 0 00.364.624l5.42 3.087-1.876 1.07a.067.067 0 01-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 01.063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 01-2.174 1.807V12.38a.71.71 0 00-.363-.623zm1.867-2.773a6.04 6.04 0 00-.132-.078l-4.44-2.53a.731.731 0 00-.729 0l-5.42 3.088V7.325a.068.068 0 01.027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 01-.036-.051V6.559c.001-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 00-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z" fill="currentColor"></path>`);
  }
  if (icon === "gemini") {
  return ccsSvg(
    "gemini",
    "0 0 24 24",
    '<title>Gemini</title><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.68 6.452 14.147 14.147 0 01-4.45 3.001c-.65.279-1.32.507-2.006.686a.503.503 0 000 .974c.686.179 1.356.407 2.006.686a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.68 6.452.503.503 0 00.975 0 14.111 14.111 0 013.678-6.452 14.147 14.147 0 014.45-3.001c.65-.279 1.32-.507 2.006-.686a.503.503 0 000-.974 14.147 14.147 0 01-2.006-.686z" fill="currentColor"></path>',
  );
}

  if (icon === "hermes") {
    return `<img class="agent-brand-icon agent-brand-icon--image agent-brand-icon--hermes" src="${hermesIconUrl}" alt="" aria-hidden="true" />`;
  }

  if (icon === "opencode") {
    // Match the official favicon geometry and monochrome palette.
    // Source: https://opencode.ai/favicon.svg
    return ccsSvg(
      "opencode",
      "0 0 512 512",
      '<title>OpenCode</title><rect width="512" height="512" fill="#131010"></rect><path d="M320 224V352H192V224H320Z" fill="#5A5858"></path><path fill-rule="evenodd" clip-rule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="#FFFFFF"></path>',
    );
  }

  if (icon === "openclaw") {
    // Static paths from OpenClaw's ui/public/favicon.svg; animations omitted for this compact mark.
    const gradientId = `openclaw-gradient-${++openClawIconSequence}`;
    return ccsSvg(
      "openclaw",
      "0 0 120 120",
      `<title>OpenClaw</title><defs><linearGradient id="${gradientId}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#ff4d4d"/><stop offset="100%" stop-color="#991b1b"/></linearGradient></defs><path d="M60 10 C30 10 15 35 15 55 C15 75 30 95 45 100 L45 110 L55 110 L55 100 C55 100 60 102 65 100 L65 110 L75 110 L75 100 C90 95 105 75 105 55 C105 35 90 10 60 10Z" fill="url(#${gradientId})"/><path d="M20 45 C5 40 0 50 5 60 C10 70 20 65 25 55 C28 48 25 45 20 45Z" fill="url(#${gradientId})"/><path d="M100 45 C115 40 120 50 115 60 C110 70 100 65 95 55 C92 48 95 45 100 45Z" fill="url(#${gradientId})"/><path d="M45 15 Q35 5 30 8M75 15 Q85 5 90 8" stroke="#ff4d4d" stroke-width="3" stroke-linecap="round"/><circle cx="45" cy="35" r="6" fill="#050810"/><circle cx="75" cy="35" r="6" fill="#050810"/><circle cx="46" cy="34" r="2.5" fill="#00e5cc"/><circle cx="76" cy="34" r="2.5" fill="#00e5cc"/>`,
    );
}

  if (icon === "dsh") {
    // Profile layers: DeepSeek Harness boots one ordered stack of profile
    // patches, so the mark shows a stack rather than a vendor letter.
    return ccsSvg(
      "dsh",
      "0 0 24 24",
      '<title>DeepSeek Harness</title><path d="M12 2.6 21.4 7.8 12 13 2.6 7.8 12 2.6Z" fill="currentColor"></path><path d="M2.6 12.2 12 17.4l9.4-5.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"></path><path d="M2.6 16.3 12 21.3l9.4-5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" opacity="0.42"></path>',
    );
  }

  if (icon === "workbuddy") {
    // `workbuddy` is a compatibility sourceApp key for the CodeBuddy CLI.
    // Use a neutral terminal mark instead of implying the WorkBuddy desktop app.
    return ccsSvg(
      "workbuddy",
      "0 0 24 24",
      '<title>CodeBuddy CLI</title><rect x="2.5" y="3.5" width="19" height="17" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"></rect><path d="m7 9 2.5 2.5L7 14m5 0h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path>',
    );
  }

  return `<span class="agent-brand-icon__fallback">${escapeIconFallback(fallback.trim().slice(0, 1).toUpperCase() || "A")}</span>`;
}
