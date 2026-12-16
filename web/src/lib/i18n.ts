import { computed, ref } from "vue";

export type Locale = "zh" | "en";

const LOCALE_KEY = "ktv_locale";

function detectInitialLocale(): Locale {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(LOCALE_KEY);
      if (saved === "zh" || saved === "en") return saved;
    }
    if (typeof navigator !== "undefined") {
      return /^zh\b/i.test(navigator.language || "zh") ? "zh" : "en";
    }
  } catch {
    /* ignore */
  }
  return "zh";
}

export const locale = ref<Locale>(detectInitialLocale());
export const isEn = computed(() => locale.value === "en");

function syncHtmlLang(l: Locale) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = l === "en" ? "en" : "zh-CN";
  }
}
syncHtmlLang(locale.value);

export function setLocale(next: Locale): void {
  locale.value = next;
  syncHtmlLang(next);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_KEY, next);
    }
  } catch {
    /* ignore */
  }
}

export function toggleLocale(): void {
  setLocale(locale.value === "zh" ? "en" : "zh");
}

/** Reactive bilingual text selector for templates and computeds. */
export function bi(zh: string, en: string): string {
  return locale.value === "en" ? en : zh;
}
