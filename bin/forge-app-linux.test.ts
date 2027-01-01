import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { checkEnvironment } from "../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../scripts/local-gate";

const root = createGateSandbox();
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const node = Bun.which("node");
if (!node) throw new Error("These compatibility cases require Node and Bun");
const repository = "fixture/repository", service = "delegatus-github-app";
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

for (const [name, runtime] of [["Node", node], ["Bun", process.execPath]]) {
  for (const mode of ["delayed", "fallback", "roundtrip"]) {
    test.skipIf(process.platform === "win32")(`${name}: Linux ${mode} uses the legacy external provider`, async () => {
      const env = isolatedEnvironment(path.join(root, `${name}-${mode}`), checkEnvironment(process.env));
      const bin = path.join(env.HOME!, "bin"), provider = path.join(env.HOME!, "provider.mjs");
      const client = path.join(env.HOME!, "client.mjs"), log = path.join(env.HOME!, "calls.ndjson"), item = path.join(env.HOME!, "item");
      const value = mode === "roundtrip" ? "opaque\nfixture\nmaterial\n" : "opaque fixture credential";
      fs.mkdirSync(bin);
      fs.writeFileSync(provider, `import fs from 'node:fs';
        const args=process.argv.slice(2);
        fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
        if(args[0]==='store'){let value='';for await(const chunk of process.stdin)value+=chunk;fs.writeFileSync(${JSON.stringify(item)},value);}
        else if(${JSON.stringify(mode)}==='fallback'&&args.at(-1)==='fixture/repository'){
          process.stderr.write('Cannot access a locked collection\\n');process.exitCode=1;
        }else{
          if(${JSON.stringify(mode)}==='delayed')await new Promise(resolve=>setTimeout(resolve,2500));
          process.stdout.write(${mode === "roundtrip" ? `fs.readFileSync(${JSON.stringify(item)},'utf8')` : JSON.stringify(value)});
        }`);
      fs.writeFileSync(path.join(bin, "secret-tool"), `#!/bin/sh\nexec ${quote(node)} ${quote(provider)} "$@"\n`, { mode: 0o700 });
      fs.writeFileSync(client, `import {productionPorts} from ${JSON.stringify(new URL("./forge-app-token.mjs", import.meta.url).pathname)};
        const ports=productionPorts(process.env,process.cwd(),{platform:'linux'});
        try{${mode === "roundtrip" ? `await ports.storeCredential('${repository}',${JSON.stringify(value)});` : ""}
          console.log(JSON.stringify({value:await ports.readCredential('${repository}')}));}
        catch(error){console.log(JSON.stringify({error:error.message}));}`);
      const child = Bun.spawn([runtime!, client], { cwd: env.HOME, env: { ...env, PATH: bin,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/session-bus", LLV_AGENT_FORGE_REPOSITORIES: "FIXTURE/REPOSITORY",
      }, stdout: "pipe", stderr: "pipe" });
      let result: [number, string, string];
      try { result = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]); }
      finally { if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; } }
      expect(result[0]).toBe(0); expect(result[2]).toBe("");
      expect(JSON.parse(result[1])).toEqual({ value });
      const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const lookup = (slug: string) => ["lookup", "service", service, "repository", slug];
      expect(calls).toEqual(mode === "fallback" ? [lookup(repository), lookup("FIXTURE/REPOSITORY")]
        : mode === "roundtrip" ? [["store", "--label=Delegatus GitHub App", "service", service, "repository", repository], lookup(repository)] : [lookup(repository)]);
    });
  }
}
