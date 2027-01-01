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
import { REQUESTS_PATH } from "./lib/paths";
import { RequestsPage } from "./components/RequestsPage";
import { Section } from "./components/Section";
import { Usage } from "./components/Usage";
import { useAsyncData } from "./lib/useAsyncData";
import { usePath } from "./lib/router";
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
            <Section
                id="accounts"
                title="Accounts"
                aside={
                    <button
                        className="button button--primary"
                        type="button"
                        aria-expanded={pickerOpen}
                        aria-controls="provider-picker"
                        onClick={() => setPickerOpen((value) => !value)}
                    >
                        {pickerOpen ? "Close" : "Add provider"}
                    </button>
                }
            >
                {pickerOpen && <ProviderPicker />}
                <LoginFlow />
                <Accounts />
            </Section>

            <Usage />
        </>
    );
}

function Overview() {
    const [whoami] = useAsyncData(getWhoami);
    if (whoami.phase === "loading") {
        return null;
    }

    const access = whoami.phase === "ready" ? whoami.data : undefined;
    return (
        <>
            {access?.acl && <YourAccess access={access} />}
            {access?.admin !== false && (
                <VaultProvider>
                    <LoginProvider>
                        <Vault />
                    </LoginProvider>
                </VaultProvider>
            )}
            <Activity />
        </>
    );
}

function App() {
    const isRequestsPage = usePath() === REQUESTS_PATH;
    return (
        <div className={isRequestsPage ? "shell shell--wide" : "shell"}>
            <main>{isRequestsPage ? <RequestsPage /> : <Overview />}</main>
            <footer>
                <BuildInfo />
            </footer>
        </div>
    );
}

render(<App />, document.getElementById("app")!);
