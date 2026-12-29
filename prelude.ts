/** The host functions the prelude's globals call; the sandbox registers them under these names. */
export const HOST = { agent: "__agent", phase: "__phase", log: "__log", callTool: "__call_tool", trajectory: "__trajectory", workflowSource: "__workflow_source" } as const;
/**
 * The script a run executes: the globals the model writes against, defined over the host functions __agent, __phase, __log,
 * __call_tool, __trajectory and __workflow_source, then the model's script as an async function body (so it may redeclare any
 * of these names). Each run's calls are answered by the host's onCall for that run. A child script run by workflow()
 * shares these globals, has its own ARGS, and cannot call workflow() itself. `token`
 * is what the host takes a child's source to be asked with: a child, compiled in the global scope, cannot read it.
 */
export function scriptSource(args: object, script: string, token: string): string {
  return `const __token = ${JSON.stringify(token)};
const __freeze = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(__freeze);
    Object.freeze(value);
  }
  return value;
};
const ARGS = __freeze(JSON.parse(${JSON.stringify(JSON.stringify(args))}));
const phase = (name) => ${HOST.phase}({ name: String(name) });
const log = (...values) => ${HOST.log}(...values);
const call_tool = (name, args = {}) => ${HOST.callTool}({ name, args });
const trajectory = (query = {}) => ${HOST.trajectory}({ query });
const agent = (prompt, options = {}) => {
  let handle, first;
  const turn = async (text, extra) => { const done = await ${HOST.agent}({ ...extra, handle, prompt: text }); handle = done.handle; return done.output; };
  const next = (text, extra) => (first ??= turn(prompt, options)).then(() => turn(text, extra));
  next.then = (resolve, reject) => (first ??= turn(prompt, options)).then(resolve, reject);
  return next;
};
const __message = (error) => {
  if (error instanceof Error) return error.name && error.name !== "Error" ? \`\${error.name}: \${error.message}\` : error.message;
  if (error && typeof error === "object") {
    const msg = typeof error.message === "string" ? error.message : undefined;
    const name = typeof error.name === "string" && error.name !== "Error" ? error.name : undefined;
    if (msg) return name ? \`\${name}: \${msg}\` : msg;
    try { return JSON.stringify(error); } catch {}
  }
  return String(error);
};
const __CONFIG_ERROR = /^(?:agent: (?:prompt|level|role|workspace|give workspace)|schema (?:must be a JSON Schema object|cannot be checked:)|A new agent needs a schema|Tools must be selected from|MCP server "[^"]*" has no connected tools|Select a Pi model before starting|Model is unknown or unauthenticated:|levels(?:\.[a-z]+)? in )/;
const __isFatal = (error) => {
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) return true;
  const name = error && typeof error === "object" ? error.name : undefined;
  if (name === "TypeError" || name === "ReferenceError" || name === "SyntaxError") return true;
  const msg = error instanceof Error ? error.message : error && typeof error === "object" && typeof error.message === "string" ? error.message : "";
  return __CONFIG_ERROR.test(msg);
};
const __note = (line) => log(line).catch(() => {});
const parallel = async (items, fn) => {
  if (!Array.isArray(items)) throw new TypeError("parallel: items must be an array");
  if (typeof fn !== "function") throw new TypeError("parallel: fn must be a function");
  return await Promise.all(items.map(async (item, index) => {
    try { return await fn(item, index); }
    catch (error) {
      await __note(\`parallel item \${index} failed: \${__message(error)}\`);
      if (__isFatal(error)) throw error;
      return null;
    }
  }));
};
const pipeline = async (items, ...stages) => {
  if (!Array.isArray(items)) throw new TypeError("pipeline: items must be an array");
  stages.forEach((stage, k) => { if (typeof stage !== "function") throw new TypeError(\`pipeline: stage \${k} must be a function\`); });
  const results = [];
  for (const [index, item] of items.entries()) {
    let current = item;
    for (const [k, stage] of stages.entries()) {
      if (current === null || current === undefined) break;
      try { current = await stage(current, item, index); }
      catch (error) {
        await __note(\`pipeline item \${index} stage \${k} failed: \${__message(error)}\`);
        if (__isFatal(error)) throw error;
        current = null;
      }
    }
    results.push(current ?? null);
  }
  return results;
};
const __AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const __NAMES = ["ARGS", "agent", "parallel", "pipeline", "phase", "log", "call_tool", "trajectory", "workflow"];
const __workflowIn = (nested) => async (ref, args) => {
  if (nested) throw new Error("workflow() cannot be nested more than one level");
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) throw new TypeError("workflow: ref must be { script } or { scriptPath }");
  const keys = ["script", "scriptPath"].filter((key) => ref[key] !== undefined);
  if (keys.length !== 1 || typeof ref[keys[0]] !== "string" || ref[keys[0]] === "") throw new TypeError("workflow: ref must have exactly one of script or scriptPath, a non-empty string");
  const snapshot = __freeze(JSON.parse(JSON.stringify(args ?? {})));
  const source = await ${HOST.workflowSource}({ token: __token, ref: { [keys[0]]: ref[keys[0]] }, args: snapshot });
  const child = new __AsyncFunction(...__NAMES, "return await (async () => {\\n" + source + "\\n})();");
  return await child(snapshot, agent, parallel, pipeline, phase, log, call_tool, trajectory, __workflowIn(true));
};
const workflow = __workflowIn(false);
return await (async () => {
${script}
})();`;
}
