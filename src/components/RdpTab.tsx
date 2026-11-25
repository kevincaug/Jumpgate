import type { Connection } from "../lib/types";
import type { SessionStatus } from "./TerminalTab";

interface Props {
  sessionId: string;
  connection: Connection;
  active: boolean;
  onStatus: (s: SessionStatus) => void;
  onReconnect: () => void;
  notify: (msg: string, error?: boolean) => void;
}

/** Placeholder until the embedded RDP client lands. */
export function RdpTab({ connection }: Props) {
  return (
    <div className="welcome">
      <div className="card">
        <h1>Remote Desktop</h1>
        <p>Embedded RDP for {connection.host} is being built in the next phase.</p>
      </div>
    </div>
  );
}
