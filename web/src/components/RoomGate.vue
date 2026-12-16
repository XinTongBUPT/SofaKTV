<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { roomRole, roomEnabled } from "../lib/session";
import { bi, locale, toggleLocale } from "../lib/i18n";

const router = useRouter();
async function enter(role: "admin" | "guest" | null) {
  roomRole.value = role;
  if (role === "guest" && ["/admin", "/library"].includes(location.pathname)) await router.replace("/search");
  ready.value = !!role;
}

const ready = ref(false);
const loading = ref(true);
const busy = ref(false);
const code = ref("");
const error = ref("");

onMounted(async () => {
  try {
    const response = await fetch("/api/session");
    if (!response.ok) throw new Error(bi("无法连接聚会主机，请确认主机和公网入口已启动", "Unable to connect to the host"));
    const session = await response.json();
    roomEnabled.value = session.enabled;
    await enter(session.role);
  } catch (e) { error.value = String(e); }
  finally { loading.value = false; }
});

async function join() {
  busy.value = true;
  error.value = "";
  try {
    const response = await fetch("/api/session/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.value }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || bi("加入失败", "Failed to join"));
    code.value = "";
    await enter(body.role);
  } catch (e) { error.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; }
}
</script>

<template>
  <slot v-if="ready" />
  <main v-else class="min-h-screen grid place-items-center p-6">
    <form class="card w-full max-w-sm space-y-5" @submit.prevent="join">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h1 class="text-2xl font-bold">{{ bi("加入 KTV 聚会", "Join KTV Party") }}</h1>
          <p class="text-sm text-muted mt-2">{{ bi("输入主持人提供的房间口令，即可点歌和控制播放。手机流量也能加入。", "Enter the room passcode from the host to queue songs and control playback.") }}</p>
        </div>
        <button
          type="button"
          class="text-xs px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-white/80 shrink-0"
          @click="toggleLocale"
        >
          {{ locale === "zh" ? "EN" : "中" }}
        </button>
      </div>
      <p v-if="loading" role="status">{{ bi("正在连接聚会主机…", "Connecting to host…") }}</p>
      <template v-else>
        <label for="room-code" class="block text-sm">{{ bi("房间口令", "Room Passcode") }}</label>
        <input id="room-code" v-model="code" type="password" autocomplete="current-password"
          required maxlength="256" class="w-full rounded-lg bg-black/30 border border-white/20 p-3" />
        <button class="btn-primary w-full" :disabled="busy">{{ busy ? bi("加入中…", "Joining…") : bi("加入聚会", "Join Room") }}</button>
        <p class="text-xs text-muted">{{ bi("主持人可输入自己的管理口令进入管理页面。", "Hosts can enter the admin code to manage settings.") }}</p>
      </template>
      <p v-if="error" role="alert" class="text-red-400 text-sm">{{ error }}</p>
    </form>
  </main>
</template>
