import { createDomDriver } from "../src/dom.js";
import { serveFrame } from "../src/frames.js";

/** One bundle for both sides: in a frame it serves the hands, in the page it is them. */
if (window.parent !== window) serveFrame((clip) => createDomDriver({ frames: true, clip }));
else Object.assign(window, { hands: createDomDriver({ frames: true, ignore: (element) => element.closest("[data-call]") !== null }) });
