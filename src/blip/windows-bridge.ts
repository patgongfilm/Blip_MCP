/**
 * Windows: Blip's engine listens on a Unix-domain socket file, which Node can't open there
 * (Node's "path" connections are named pipes on Windows). A small PowerShell helper, built into
 * Windows, opens it instead: it listens on a loopback TCP port and relays each connection to
 * Blip's socket. DRPC framing and protobuf stay in TypeScript.
 *
 * Every connection must start with a random token that only this process and its helper know,
 * so other users on the computer can't reach Blip through the port. The helper then answers one
 * byte (1 = connected to Blip, 0 = Blip isn't listening) and relays bytes both ways.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";

/** Written for Windows PowerShell 5.1 (.NET Framework 4.x, C# 5): no newer syntax. */
const HELPER_SCRIPT = String.raw`param([string]$SocketPath, [int]$ParentPid)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace BlipBridge
{
    public class UnixEndPoint : EndPoint
    {
        private readonly byte[] path;
        public UnixEndPoint(string socketPath) { path = Encoding.UTF8.GetBytes(socketPath); }
        public override AddressFamily AddressFamily { get { return AddressFamily.Unix; } }
        public override SocketAddress Serialize()
        {
            SocketAddress address = new SocketAddress(AddressFamily.Unix, 2 + path.Length + 1);
            for (int i = 0; i < path.Length; i++) address[2 + i] = path[i];
            address[2 + path.Length] = 0;
            return address;
        }
        public override EndPoint Create(SocketAddress address) { return this; }
    }

    public static class Program
    {
        private static string socketPath;
        private static byte[] token;

        public static void Run(string path, int parentPid)
        {
            socketPath = path;
            token = Encoding.ASCII.GetBytes(Environment.GetEnvironmentVariable("BLIP_BRIDGE_TOKEN") ?? "");
            if (token.Length < 32) throw new Exception("missing token");
            if (Encoding.UTF8.GetByteCount(path) > 107) throw new Exception("socket path too long");

            Thread watcher = new Thread(delegate()
            {
                try { Process.GetProcessById(parentPid).WaitForExit(); } catch (Exception) { }
                Environment.Exit(0);
            });
            watcher.IsBackground = true;
            watcher.Start();

            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            Console.Out.WriteLine("PORT " + ((IPEndPoint)listener.LocalEndpoint).Port);
            Console.Out.Flush();
            while (true)
            {
                TcpClient client = listener.AcceptTcpClient();
                Thread worker = new Thread(delegate() { Serve(client); });
                worker.IsBackground = true;
                worker.Start();
            }
        }

        private static void Serve(TcpClient client)
        {
            Socket unix = null;
            try
            {
                client.NoDelay = true;
                NetworkStream tcp = client.GetStream();
                tcp.ReadTimeout = 5000;
                byte[] got = new byte[token.Length];
                int have = 0;
                while (have < got.Length)
                {
                    int read = tcp.Read(got, have, got.Length - have);
                    if (read <= 0) return;
                    have += read;
                }
                int diff = 0;
                for (int i = 0; i < got.Length; i++) diff |= got[i] ^ token[i];
                if (diff != 0) return;
                tcp.ReadTimeout = Timeout.Infinite;

                unix = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                try { unix.Connect(new UnixEndPoint(socketPath)); }
                catch (Exception) { tcp.WriteByte(0); return; }
                tcp.WriteByte(1);

                Socket blip = unix;
                Thread up = new Thread(delegate()
                {
                    try
                    {
                        byte[] buffer = new byte[65536];
                        while (true)
                        {
                            int read = tcp.Read(buffer, 0, buffer.Length);
                            if (read <= 0) break;
                            int sent = 0;
                            while (sent < read) sent += blip.Send(buffer, sent, read - sent, SocketFlags.None);
                        }
                    }
                    catch (Exception) { }
                    try { blip.Close(); } catch (Exception) { }
                    try { client.Close(); } catch (Exception) { }
                });
                up.IsBackground = true;
                up.Start();

                byte[] down = new byte[65536];
                while (true)
                {
                    int read = unix.Receive(down, 0, down.Length, SocketFlags.None);
                    if (read <= 0) break;
                    tcp.Write(down, 0, read);
                }
            }
            catch (Exception) { }
            finally
            {
                try { if (unix != null) unix.Close(); } catch (Exception) { }
                try { client.Close(); } catch (Exception) { }
            }
        }
    }
}
'@
[BlipBridge.Program]::Run($SocketPath, $ParentPid)
`;

const START_TIMEOUT_MS = 30000;

function notListening() {
  return Object.assign(new Error("Blip isn't listening"), { code: "ECONNREFUSED" });
}

function bridgeError(detail: string) {
  return Object.assign(new Error(`The Windows helper that connects to Blip failed: ${detail}`), { code: "EBRIDGE" });
}

function defaultPowerShell() {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export class WindowsBridge {
  private child?: ChildProcess;
  private ready?: Promise<number>;
  private readonly token = randomBytes(24).toString("hex");

  constructor(
    private readonly socketPath: () => string,
    private readonly powershell = defaultPowerShell(),
  ) {}

  /** Starts the helper if it isn't running and returns its port. */
  private port(): Promise<number> {
    this.ready ??= this.start().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private start(): Promise<number> {
    const dir = join(tmpdir(), "blip-mcp");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "blip-bridge.ps1");
    writeFileSync(script, HELPER_SCRIPT, "utf8");
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
    const child = spawn(this.powershell, [...args, "-SocketPath", this.socketPath(), "-ParentPid", String(process.pid)], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, BLIP_BRIDGE_TOKEN: this.token },
    });
    this.child = child;
    process.once("exit", () => child.kill());
    return new Promise<number>((done, failed) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill();
        failed(bridgeError("it didn't start in time"));
      }, START_TIMEOUT_MS);
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const match = /PORT (\d+)/.exec(out);
        if (match) {
          clearTimeout(timer);
          done(Number(match[1]));
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => (err = (err + chunk.toString("utf8")).slice(-2000)));
      child.on("error", (error) => {
        clearTimeout(timer);
        failed(bridgeError(error.message));
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = undefined;
          this.ready = undefined; // Started again on the next call.
        }
        failed(bridgeError(err.trim() || `it stopped (exit code ${code})`));
      });
      // Never keep the MCP server alive just for the helper.
      child.unref();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      (child.stderr as unknown as { unref?: () => void }).unref?.();
    });
  }

  /** A connection to Blip through the helper. Emits ECONNREFUSED when Blip isn't listening. */
  async connector(): Promise<() => Duplex> {
    const port = await this.port();
    return () => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.write(this.token);
      let awaitingStatus = true;
      const stream = new Duplex({
        write: (chunk, encoding, callback) => socket.write(chunk, encoding, callback),
        read: () => {},
        destroy: (error, callback) => {
          socket.destroy();
          callback(error);
        },
      });
      socket.on("data", (chunk: Buffer) => {
        let data = chunk;
        if (awaitingStatus) {
          awaitingStatus = false;
          if (data[0] !== 1) return void stream.destroy(notListening());
          data = data.subarray(1);
          if (!data.length) return;
        }
        stream.push(data);
      });
      socket.on("error", (error) => stream.destroy(bridgeError(error.message)));
      socket.on("close", () => stream.destroy(awaitingStatus ? bridgeError("it closed the connection") : undefined));
      return stream;
    };
  }

  /** Whether Blip accepts a connection right now. */
  async isListening(): Promise<boolean> {
    let port: number;
    try {
      port = await this.port();
    } catch {
      return false;
    }
    return new Promise<boolean>((done) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.write(this.token);
      const finish = (value: boolean) => {
        socket.destroy();
        done(value);
      };
      socket.once("data", (chunk: Buffer) => finish(chunk[0] === 1));
      socket.once("error", () => finish(false));
      socket.once("close", () => finish(false));
    });
  }

  stop() {
    this.child?.kill();
    this.child = undefined;
    this.ready = undefined;
  }
}
