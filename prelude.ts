/** The host functions the prelude's globals call; the sandbox registers them under these names. */
export const HOST = { agent: "__agent", phase: "__phase", log: "__log", callTool: "__call_tool", trajectory: "__trajectory" } as const;
/**
 * The script a run executes: the globals the model writes against, defined over the host functions __agent, __phase, __log,
 * __call_tool and __trajectory, then the model's script as an async function body (so it may redeclare any of these names).
 * Every host call carries the run's id, since one sandbox serves every run.
 */
export function scriptSource(runId: string, args: object, script: string): string {
  return `const __RUN = ${JSON.stringify(runId)};
const ARGS = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(args))}));
const phase = (name) => ${HOST.phase}({ run: __RUN, name: String(name) });
const log = (...values) => ${HOST.log}(__RUN, ...values);
const call_tool = (name, args = {}) => ${HOST.callTool}({ run: __RUN, name, args });
const trajectory = (query = {}) => ${HOST.trajectory}({ run: __RUN, query });
const agent = (prompt, options = {}) => {
  let handle, first;
  const turn = async (text, extra) => { const done = await ${HOST.agent}({ ...extra, run: __RUN, handle, prompt: text }); handle = done.handle; return done.output; };
  const next = (text, extra) => (first ??= turn(prompt, options)).then(() => turn(text, extra));
  next.then = (resolve, reject) => (first ??= turn(prompt, options)).then(resolve, reject);
  return next;
};
const parallel = (items, fn) => Promise.all(items.map((item, index) => fn(item, index)));
const pipeline = async (items, fn) => { const results = []; for (const [index, item] of items.entries()) results.push(await fn(item, index)); return results; };
return await (async () => {
${script}
})();`;
}
