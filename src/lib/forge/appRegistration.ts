import "@/lib/state/owner/tool";
import { statePath } from "@/lib/configDir";

// The installed operator command uses the same resolver and serialized writer
// as the connection service. This adapter is also shipped as a standalone bundle.
export { declareForgeAppRepository, forgeAppRepositories } from "@/lib/git/agentForgeCredentials";
export const registrationAuditPath = () => statePath("forge-app-tokens.ndjson");
