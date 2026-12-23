import type { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { LoginSessions } from "./login-session";
import type { ProviderPolicy } from "./provider-policy";

export interface ControlContext {
    brokerBase: string;
    policy: ProviderPolicy;
    sessions: LoginSessions;
    storage: AuthStorage;
    store: SqliteAuthCredentialStore;
}
