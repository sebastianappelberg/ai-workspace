import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
export default function Shell({ sessionId }: { sessionId: string }) {
  const parent = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!parent.current) return;
    const terminal = new Terminal({
        fontSize: 13,
        fontFamily: "monospace",
        theme: { background: "#202824", foreground: "#e6ece6" },
        convertEol: true,
      }),
      fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(parent.current);
    fit.fit();
    let ws: WebSocket,
      closed = false,
      timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      ws = new WebSocket(
        `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/${sessionId}/terminal`,
      );
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        terminal.reset();
        ws.send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows }));
      };
      ws.onmessage = (e) =>
        terminal.write(
          typeof e.data === "string" ? e.data : new Uint8Array(e.data),
        );
      ws.onclose = () => {
        if (!closed) {
          terminal.writeln("\r\nReconnecting to shell…");
          timer = setTimeout(connect, 1500);
        }
      };
    };
    connect();
    const input = terminal.onData((data) => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ input: data }));
    });
    const observer = new ResizeObserver(() => {
      fit.fit();
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows }));
    });
    observer.observe(parent.current);
    return () => {
      closed = true;
      clearTimeout(timer);
      ws.close();
      input.dispose();
      observer.disconnect();
      terminal.dispose();
    };
  }, [sessionId]);
  return (
    <div className="shell">
      <div className="shell-terminal" ref={parent} />
    </div>
  );
}
