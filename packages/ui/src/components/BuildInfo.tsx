import { getVersion } from "../api/client";
import { useAsyncData } from "../lib/useAsyncData";

export function BuildInfo() {
    const [version] = useAsyncData(getVersion);
    return version.phase === "ready" ? <span className="build-info">Build {version.data.commit}</span> : null;
}
