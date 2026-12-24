import "./app.css";
import { LoginProvider, useLogin } from "./state/LoginContext";
import { useEffect, useRef, useState } from "preact/hooks";
import { Accounts } from "./components/Accounts";
import { Activity } from "./components/Activity";
import { BuildInfo } from "./components/BuildInfo";
import { getWhoami } from "./api/client";
import { LoginFlow } from "./components/LoginFlow";
import { ProviderPicker } from "./components/ProviderPicker";
import { render } from "preact";
import { Usage } from "./components/Usage";
import { useAsyncData } from "./lib/useAsyncData";
import { VaultProvider } from "./state/VaultContext";
import { YourAccess } from "./components/YourAccess";

function Vault() {
    const [pickerOpen, setPickerOpen] = useState(false);
    const { login } = useLogin();
    const previousSessionIdRef = useRef<string>("");

    useEffect(() => {
        if (login && login.state === "pending" && login.sessionId !== previousSessionIdRef.current) {
            previousSessionIdRef.current = login.sessionId;
            setPickerOpen(false);
        }
    }, [login]);

    return (
        <>
            <section className="section" aria-labelledby="accounts-heading">
                <div className="section__head">
                    <h2 id="accounts-heading">Accounts</h2>
                    <button
                        className="button button--primary"
                        type="button"
                        aria-expanded={pickerOpen}
                        aria-controls="provider-picker"
                        onClick={() => setPickerOpen((value) => !value)}
                    >
                        {pickerOpen ? "Close" : "Add provider"}
                    </button>
                </div>

                {pickerOpen && <ProviderPicker />}
                <LoginFlow />
                <Accounts />
            </section>

            <Usage />
        </>
    );
}

function App() {
    const [whoami, loadWhoami] = useAsyncData(getWhoami);
    useEffect(() => void loadWhoami(), [loadWhoami]);

    if (whoami.phase === "loading") {
        return null;
    }

    const access = whoami.phase === "ready" ? whoami.data : undefined;
    return (
        <div className="shell">
            <main>
                {access?.acl && <YourAccess access={access} />}
                {access?.admin !== false && (
                    <VaultProvider>
                        <LoginProvider>
                            <Vault />
                        </LoginProvider>
                    </VaultProvider>
                )}
                <Activity />
            </main>
            <footer>
                <BuildInfo />
            </footer>
        </div>
    );
}

render(<App />, document.getElementById("app")!);
