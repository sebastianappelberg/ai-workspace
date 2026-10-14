import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { currentPalette, onThemeChange } from "./theme.ts";
import { terminalRetries } from "../shared/terminal.ts";
const terminalTheme = () => {
  const palette = currentPalette();
  return {
    background: palette["terminal-bg"],
    foreground: palette["terminal-fg"],
    cursor: palette["terminal-fg"],
  };
};
export default function Shell({ sessionId }: { sessionId: string }) {
  const parent = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!parent.current) return;
    const terminal = new Terminal({
        fontSize: 13,
        fontFamily: "monospace",
        theme: terminalTheme(),
        convertEol: true,
      }),
      fit = new FitAddon();
    terminal.loadAddon(fit);
    const stopTheme = onThemeChange(
      () => (terminal.options.theme = terminalTheme()),
    );
    terminal.open(parent.current);
    fit.fit();
    let ws: WebSocket,
      closed = false,
      timer: ReturnType<typeof setTimeout>,
      delay = 1500,
      openedAt = 0;
    const connect = () => {
      ws = new WebSocket(
        `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/${sessionId}/terminal`,
      );
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        openedAt = Date.now();
        terminal.reset();
        ws.send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows }));
      };
      ws.onmessage = (e) =>
        terminal.write(
          typeof e.data === "string" ? e.data : new Uint8Array(e.data),
        );
      // The server closes with the reason a shell is unavailable; refusals
      // that need the owner to act are shown without retrying.
      ws.onclose = (e) => {
        if (closed) return;
        const reason = e.reason || "Connection to the shell was lost";
        if (!terminalRetries(e.code)) {
          terminal.writeln(`\r\nShell unavailable: ${reason}.`);
          return;
        }
        // Shells that keep failing right away are retried less often.
        if (openedAt && Date.now() - openedAt > 10_000) delay = 1500;
        openedAt = 0;
        terminal.writeln(`\r\n${reason}. Reconnecting to shell…`);
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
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
      stopTheme();
      terminal.dispose();
    };
  }, [sessionId]);
  return (
    <div className="shell">
      <div className="shell-terminal" ref={parent} />
    </div>
  );
}
