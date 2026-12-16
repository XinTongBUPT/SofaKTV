import { ref } from "vue";
export const roomRole = ref<"admin" | "guest" | null>(null);
export const roomEnabled = ref(false);

const NICK_KEY = "ktv_guest_nickname";
const CLIENT_ID_KEY = "ktv_client_id";

export const guestNickname = ref<string>(
  typeof localStorage !== "undefined" ? localStorage.getItem(NICK_KEY) ?? "" : "",
);

export function getClientId(): string {
  if (typeof localStorage === "undefined") return "c-web";
  let id = localStorage.getItem(CLIENT_ID_KEY);
  if (!id || !id.startsWith("c-")) {
    id = "c-" + Math.random().toString(36).slice(2, 8);
    localStorage.setItem(CLIENT_ID_KEY, id);
  }
  return id;
}

export function setGuestNickname(name: string): void {
  const clean = name.trim().slice(0, 16);
  guestNickname.value = clean;
  if (typeof localStorage !== "undefined") {
    if (clean) localStorage.setItem(NICK_KEY, clean);
    else localStorage.removeItem(NICK_KEY);
  }
}

export async function leaveRoom() {
  await fetch("/api/session/leave", { method: "POST" });
  location.reload();
}
