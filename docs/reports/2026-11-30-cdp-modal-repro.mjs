// Offline audit fixture. Uses the production guard and dispatch loop, but no socket or EDA.
// Run from the checkout using Node 22.18+ (built-in TS stripping).
// Exit 1 means the observed handling did not meet the expected post-fix contract.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

if (process.argv.length > 3) throw new Error("Usage: node <script> [trusted candidate checkout]");
const source = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2], "src/cdp/input.ts"))
  : new URL("../../src/cdp/input.ts", import.meta.url);
const { dispatchCdpInput } = await import(source.href);

const target = "1234567890ABCDEF1234567890ABCDEF";
const documentUuid = "1234567890abcdef";
const origin = "https://client";
const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

function node(tag, attributes, box, visible = true) {
  return {
    tagName: tag.toUpperCase(),
    className: attributes.class ?? "",
    matches(selector) {
      return selector.split(",").some((part) => {
        const m = /^(dialog)?(?:\[([\w-]+)(?:(\*=|=)"([^"]*)")?\])?$/.exec(part.trim());
        if (!m || (!m[1] && !m[2])) throw new Error(`Fixture does not implement selector: ${part}`);
        const [, el, attr, op, value] = m;
        if (el && el !== tag) return false;
        if (!attr) return true;
        if (!Object.hasOwn(attributes, attr)) return false;
        if (op === "*=") return attributes[attr].includes(value);
        return !op || attributes[attr] === value;
      });
    },
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
    closest: (selector) =>
      selector === "[inert]" && Object.hasOwn(attributes, "inert") ? {} : null,
    checkVisibility: () => visible,
    style: {
      display: visible ? "block" : "none",
      visibility: "visible",
      opacity: "1",
    },
    getBoundingClientRect: () => box,
  };
}

async function scenario(
  name,
  {
    top = [],
    inner = [],
    afterAwait = [],
    afterClick = [],
    clickCount = 1,
    actionKind = "click",
    expectedEvents,
    expectedStage = "pre-guard",
  },
) {
  const events = [];
  const canvas = { tagName: "CANVAS", closest: () => null };
  const viewport = { innerWidth: 800, innerHeight: 600 };
  const frameDoc = {
    URL: `${origin}/editframe`,
    readyState: "complete",
    defaultView: viewport,
    activeElement: actionKind === "text" ? node("input", {}, rect(20, 20, 40, 18)) : canvas,
    elementFromPoint: () => canvas,
    querySelectorAll: (s) => inner.filter((element) => element.matches(s)),
  };
  const frame = {
    src: frameDoc.URL,
    contentDocument: frameDoc,
    clientWidth: 800,
    clientHeight: 600,
    hasAttribute: () => false,
    getBoundingClientRect: () => rect(0, 0, 800, 600),
  };
  let guardsCompleted = false;
  const document = {
    readyState: "complete",
    activeElement: frame,
    visibilityState: "visible",
    hasFocus: () => true,
    defaultView: viewport,
    querySelector: (s) => (["#main", "#top-wrap"].includes(s) ? {} : null),
    querySelectorAll: (s) =>
      s === "iframe.editframe"
        ? [frame]
        : [
            ...top,
            ...(guardsCompleted ? afterAwait : []),
            ...(events.length === 2 ? afterClick : []),
          ].filter((element) => element.matches(s)),
    elementFromPoint: () => frame,
  };
  const ctx = {
    ...viewport,
    URL,
    document,
    getComputedStyle: (el) =>
      el?.style ?? { display: "block", visibility: "visible", opacity: "1" },
    location: new URL(`${origin}/editor`),
    _EXTAPI_ROOT_: {
      dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: documentUuid }) },
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => {
          guardsCompleted = true;
          return { uuid: documentUuid, documentType: 3 };
        },
      },
    },
  };
  const session = {
    async call(method, params) {
      if (method === "Runtime.evaluate") {
        return { result: { value: await runInNewContext(params.expression, ctx) } };
      }
      if (
        !["Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText"].includes(method)
      ) {
        throw new Error(`Unexpected method: ${method}`);
      }
      events.push(method === "Input.insertText" ? "insertText" : params.type);
      return {};
    },
  };
  const observed = { name, expectedEvents };
  try {
    const result = await dispatchCdpInput(session, {
      port: 1,
      target,
      documentUuid,
      confirm: true,
      action:
        actionKind === "text"
          ? { kind: "text", text: "fixture" }
          : actionKind === "key"
            ? { kind: "key", key: "Escape" }
            : { kind: "click", x: 100, y: 100, clickCount },
    });
    Object.assign(observed, { delivery: result.delivery, dispatched: result.dispatched });
  } catch (error) {
    Object.assign(observed, {
      code: error.code,
      stage: error.details?.stage,
      reason: error.details?.reason,
      delivery: error.details?.delivery,
      dispatched: error.details?.dispatched,
    });
  }
  observed.events = events;
  const singleClick = events.join(",") === "mousePressed,mouseReleased";
  if (expectedStage === "between-clicks") {
    observed.pass =
      singleClick &&
      observed.dispatched === expectedEvents &&
      observed.code === "CDP_INPUT_UNCERTAIN" &&
      observed.stage === expectedStage &&
      observed.reason === "modal" &&
      observed.delivery === "unknown";
  } else if (expectedEvents === 0) {
    observed.pass =
      events.length === 0 &&
      observed.code === "CDP_INPUT_GUARD" &&
      observed.stage === expectedStage &&
      observed.reason === "modal" &&
      observed.delivery === "not-sent";
  } else {
    const expected =
      actionKind === "key"
        ? "keyDown,keyUp"
        : actionKind === "text"
          ? "insertText"
          : "mousePressed,mouseReleased";
    observed.pass =
      events.join(",") === expected &&
      observed.dispatched === expectedEvents &&
      observed.delivery === "protocol-acknowledged";
  }
  return observed;
}

const openDialog = node("dialog", { open: "" }, rect(20, 20, 8, 6));
const roleDialog = node("div", { role: "dialog", "aria-modal": "true" }, rect(20, 20, 8, 6));
const cases = [
  ["clean PCB", { expectedEvents: 2 }],
  [
    "in-viewport property selector",
    {
      expectedEvents: 2,
      top: [node("div", { class: "modal-selector_fixture" }, rect(500, 50, 40, 18))],
    },
  ],
  [
    "in-viewport dialog launcher",
    {
      expectedEvents: 2,
      top: [node("div", { class: "input_open_dialog_fixture" }, rect(500, 100, 40, 18))],
    },
  ],
  [
    "off-viewport property selector",
    {
      expectedEvents: 2,
      top: [node("div", { class: "modal-selector_fixture" }, rect(850, 50, 40, 18))],
    },
  ],
  [
    "closed native HTML dialog",
    { expectedEvents: 2, top: [node("dialog", {}, rect(20, 20, 8, 6), false)] },
  ],
  ["open native HTML dialog, small and textless", { expectedEvents: 0, top: [openDialog] }],
  ["same-origin iframe ARIA dialog", { expectedEvents: 0, inner: [roleDialog] }],
  ["clean canvas key", { actionKind: "key", expectedEvents: 2 }],
  ["iframe ARIA dialog blocks key", { actionKind: "key", expectedEvents: 0, inner: [roleDialog] }],
  ["clean editable control", { actionKind: "text", expectedEvents: 1 }],
  [
    "iframe ARIA dialog blocks text",
    { actionKind: "text", expectedEvents: 0, inner: [roleDialog] },
  ],
  ["ARIA dialog appears during editor API wait", { expectedEvents: 0, afterAwait: [roleDialog] }],
  [
    "ARIA dialog opened by first click",
    { expectedEvents: 2, expectedStage: "between-clicks", clickCount: 2, afterClick: [roleDialog] },
  ],
];
const results = [];
for (const [name, options] of cases) results.push(await scenario(name, options));
for (const result of results) console.log(JSON.stringify(result));
if (results.some(({ pass }) => !pass)) process.exitCode = 1;
