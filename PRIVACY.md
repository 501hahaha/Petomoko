# Privacy notes

Petomoko is designed as a local-first desktop application. It does not intentionally send telemetry to a project-owned analytics service in the current preview.

## Data stored locally

Depending on the features you enable, the application may store settings, account labels, encrypted provider credentials, QR-login state, event logs, and conversation history in the operating system's application-data directory. The exact location is platform-specific and is not part of the source repository.

You can disable chat-history persistence in settings. Deleting the application-data directory removes local settings and history, but may also remove credentials and require you to sign in again.

## Data sent to other services

The online store uses https://api.qiebanpet.ltd by default. Requesting a sign-in code contacts the store. Confirming in the WeChat Mini Program links that WeChat identity to the desktop store session. The desktop stores its own encrypted session bound to the service origin. WeChat Bot credentials are separate. A custom store endpoint must be trusted by the operator.

When you enable a messaging channel or Agent provider, the application sends the data required for that configured integration to the corresponding service. This can include message text, media, account identifiers, prompts, and Agent results. Those services have their own terms, retention, and privacy policies.

Project Hub can send selected source excerpts to your configured Agent for analysis. Optional task notifications can include screenshots and workspace information. Check your channel and display settings before enabling these features.

The project does not control third-party provider handling. Review the provider documentation before enabling a channel, and do not connect accounts that you are not authorized to operate.

## Diagnostics

Logs and any future diagnostic export should be treated as potentially sensitive. Share only a deliberately redacted export. Never share token files, `.env` files, databases, screenshots containing messages, or full application-data directories.
