import type { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { AccessControl } from "./access";
import type { ActivityLog } from "./activity";
import type { LoginSessions } from "./login-session";
import type { ProviderPolicy } from "./provider-policy";

export interface ControlContext {
    access: AccessControl;
    activity: ActivityLog;
    brokerBase: string;
    policy: ProviderPolicy;
    sessions: LoginSessions;
    storage: AuthStorage;
    store: SqliteAuthCredentialStore;
}
