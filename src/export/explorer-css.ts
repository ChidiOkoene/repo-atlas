import { explorerCss as loadExplorerCss, explorerFontCss } from "./assets.js";

/** Inlined explorer stylesheet, including embedded OFL fonts. */
export const EXPLORER_CSS = `${explorerFontCss()}\n${loadExplorerCss()}`;
