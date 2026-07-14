const INTERACTIVE_KEYBOARD_TAGS = new Set([
  "BUTTON",
  "INPUT",
  "SELECT",
  "TEXTAREA",
  "OPTION",
  "SUMMARY",
]);

const INTERACTIVE_KEYBOARD_ROLES = new Set([
  "button",
  "checkbox",
  "link",
  "menuitem",
  "option",
  "radio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
]);

const INTERACTIVE_KEYBOARD_SELECTOR = [
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "summary",
  "a[href]",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
  "[role='button']",
  "[role='checkbox']",
  "[role='link']",
  "[role='menuitem']",
  "[role='option']",
  "[role='radio']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='switch']",
  "[role='tab']",
  "[role='textbox']",
].join(",");

type KeyboardTargetLike = {
  readonly tagName?: unknown;
  readonly isContentEditable?: unknown;
  readonly tabIndex?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
};

export function isInteractiveKeyboardTarget(target: unknown): boolean {
  if (typeof target !== "object" || target === null) return false;
  const candidate = target as KeyboardTargetLike;

  if (typeof candidate.closest === "function") {
    try {
      if (candidate.closest(INTERACTIVE_KEYBOARD_SELECTOR)) return true;
    } catch {
      // Fall through to the structural checks for non-DOM test doubles.
    }
  }

  const tagName = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
  if (INTERACTIVE_KEYBOARD_TAGS.has(tagName)) return true;
  if (candidate.isContentEditable === true) return true;
  if (typeof candidate.tabIndex === "number" && candidate.tabIndex >= 0) return true;
  if (typeof candidate.getAttribute !== "function") return false;

  if (tagName === "A" && candidate.getAttribute("href") !== null) return true;
  const contentEditable = candidate.getAttribute("contenteditable");
  if (contentEditable !== null && contentEditable.toLowerCase() !== "false") return true;
  const role = candidate.getAttribute("role")?.toLowerCase();
  return role !== undefined && INTERACTIVE_KEYBOARD_ROLES.has(role);
}
