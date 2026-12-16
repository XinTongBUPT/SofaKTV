<script setup lang="ts">
import { onMounted, onUnmounted, computed, ref } from "vue";
import { useRoute, RouterView, RouterLink } from "vue-router";
import { startWs, wsStatus, onWs } from "./lib/ws";
import { api } from "./lib/api";
import MiniPlayer from "./components/MiniPlayer.vue";
import QrPanel from "./components/QrPanel.vue";
import { roomRole, roomEnabled, leaveRoom, guestNickname, setGuestNickname } from "./lib/session";
import { bi, locale, toggleLocale } from "./lib/i18n";

const roomName = ref("SofaKTV");
onMounted(() => {
  startWs();
  fetch("/api/meta")
    .then((r) => (r.ok ? r.json() : null))
    .then((d: { room_name?: string } | null) => {
      if (d?.room_name) {
        roomName.value = d.room_name;
        document.title = d.room_name;
      }
    })
    .catch(() => {});
});
const playbackError = ref("");
const qrModalOpen = ref(false);
const nickModalOpen = ref(false);
const nickInput = ref(guestNickname.value);
const feedbackModalOpen = ref(false);
const feedbackCategory = ref("vocal");
const feedbackText = ref("");
const feedbackSending = ref(false);
const feedbackSentOk = ref(false);
const feedbackErr = ref("");
const feedbackSong = ref<{ id: number | null; title: string | null }>({ id: null, title: null });

const FEEDBACK_CATEGORIES = computed(() => [
  { id: "vocal", label: bi("消音效果", "Vocal Reduce") },
  { id: "lyrics", label: bi("歌词问题", "Lyrics") },
  { id: "audio", label: bi("音质/卡顿", "Audio / Lag") },
  { id: "search", label: bi("点歌/搜歌", "Search / Queue") },
  { id: "feature", label: bi("功能建议", "Feature") },
  { id: "other", label: bi("其他", "Other") },
] as const);

async function openFeedbackModal() {
  feedbackModalOpen.value = true;
  feedbackSentOk.value = false;
  feedbackErr.value = "";
  const p = await api.player().catch(() => null);
  feedbackSong.value = {
    id: p?.current_song?.id ?? null,
    title: p?.current_song?.title ?? null,
  };
}

async function submitFeedbackForm() {
  const msg = feedbackText.value.trim();
  if (!msg || feedbackSending.value) return;
  feedbackSending.value = true;
  feedbackErr.value = "";
  try {
    await api.submitFeedback({
      category: feedbackCategory.value,
      message: msg,
      page: route.path,
      song_id: feedbackSong.value.id,
      song_title: feedbackSong.value.title,
    });
    feedbackText.value = "";
    feedbackSentOk.value = true;
    setTimeout(() => {
      feedbackModalOpen.value = false;
      feedbackSentOk.value = false;
    }, 1100);
  } catch (err) {
    feedbackErr.value = err instanceof Error ? err.message : String(err);
  } finally {
    feedbackSending.value = false;
  }
}

function openNickModal() {
  nickInput.value = guestNickname.value;
  nickModalOpen.value = true;
}

function saveNickModal() {
  setGuestNickname(nickInput.value);
  nickModalOpen.value = false;
}
let errTimer: ReturnType<typeof setTimeout> | null = null;
const removeErrorListener = onWs((msg) => {
  if (msg.type === "player.error") {
    playbackError.value = msg.payload.message;
    if (errTimer) clearTimeout(errTimer);
    errTimer = setTimeout(() => {
      playbackError.value = "";
    }, 12000);
  } else if (
    (msg.type === "player.state" &&
      (msg.payload as { playing?: boolean; current_song?: unknown })?.playing) ||
    (msg.type === "web.command" &&
      (msg.payload as { action?: string })?.action === "load")
  ) {
    playbackError.value = "";
    if (errTimer) {
      clearTimeout(errTimer);
      errTimer = null;
    }
  }
});
onUnmounted(() => {
  removeErrorListener();
  if (errTimer) clearTimeout(errTimer);
});

const route = useRoute();
const tab = computed(() => route.path.split("/")[1] ?? "search");
const isTv = computed(() => route.meta?.layout === "tv");
const isPhoneTabRoute = computed(() =>
  ["/search", "/queue", "/now"].some((p) => route.path.startsWith(p)),
);

const wsDotClass = computed(() => ({
  "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.6)]":
    wsStatus.value === "open",
  "bg-yellow-400": wsStatus.value === "connecting",
  "bg-rose-500": wsStatus.value === "closed",
}));
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- Unified header: same nav links everywhere so /admin / /library /
         /artists can always jump back to /tv. Just the size differs. -->
    <header
      :class="[
        'flex items-center justify-between glass-bar border-b',
        isTv ? 'px-8 py-4' : 'px-4 py-3 sticky top-0 z-30',
      ]"
    >
      <RouterLink
        to="/"
        class="flex items-center gap-3 group"
        :title="bi('回主页', 'Home')"
      >
        <!-- A spinning vinyl + glowing tonearm. Pure CSS so it's crisp at
             any size and free from external assets. The needle picks up
             the accent ring on hover. -->
        <div
          :class="[
            'relative shrink-0 grid place-items-center',
            isTv ? 'w-10 h-10' : 'w-9 h-9',
          ]"
        >
          <div
            class="absolute inset-0 rounded-full bg-gradient-to-br from-accent/80 to-fuchsia-500 shadow-glow group-hover:shadow-[0_0_22px_rgba(236,72,153,0.55)] transition-shadow"
          ></div>
          <div
            class="absolute inset-[14%] rounded-full bg-bg/80 ring-1 ring-white/10 ktv-spin"
            style="
              background-image:
                repeating-radial-gradient(
                  rgba(255,255,255,0.05) 0,
                  rgba(255,255,255,0.05) 1px,
                  transparent 1px,
                  transparent 3px
                );
            "
          ></div>
          <div
            class="absolute inset-[44%] rounded-full bg-amber-300 shadow-[0_0_6px_rgba(251,191,36,0.7)]"
          ></div>
        </div>
        <div>
          <div
            :class="[
              'font-bold tracking-wider leading-none bg-clip-text text-transparent bg-gradient-to-r from-fuchsia-300 via-accent to-amber-300',
              isTv ? 'text-xl' : '',
            ]"
          >
            {{ roomName }}
          </div>
          <div
            class="text-muted mt-0.5 flex items-center gap-1.5"
            :class="isTv ? 'text-[11px]' : 'text-[10px]'"
          >
            <span
              class="inline-block w-1.5 h-1.5 rounded-full"
              :class="wsDotClass"
            ></span>
            <span>
              {{
                wsStatus === "open"
                  ? bi("在线", "Online")
                  : wsStatus === "connecting"
                    ? bi("连接中", "Connecting")
                    : bi("已断开", "Offline")
              }}
            </span>
          </div>
        </div>
      </RouterLink>
      <!-- Phone uses the bottom tab bar (搜歌/已点/播放), and the desktop-
           oriented routes (曲库/歌手/管理) don't fit the phone layout, so
           the top nav is desktop-only. -->
      <nav
        class="hidden md:flex items-center gap-2 text-xs text-muted"
      >
        <RouterLink
          to="/tv"
          class="hover:text-white transition-colors px-2 py-1 rounded"
          active-class="text-white bg-panel"
        >
          📺 {{ bi("大屏", "TV") }}
        </RouterLink>
        <RouterLink
          to="/search"
          class="hover:text-white transition-colors px-2 py-1 rounded"
          active-class="text-white bg-panel"
        >
          🎵 {{ bi("点歌", "Sing") }}
        </RouterLink>
        <RouterLink
          v-if="roomRole === 'admin'"
          to="/library"
          class="hover:text-white transition-colors px-2 py-1 rounded"
          active-class="text-white bg-panel"
        >
          📚 {{ bi("曲库", "Library") }}
        </RouterLink>
        <RouterLink
          v-if="roomRole === 'admin'"
          to="/admin"
          class="hover:text-white transition-colors px-2 py-1 rounded"
          active-class="text-white bg-panel"
        >
          ⚙ {{ bi("管理", "Admin") }}
        </RouterLink>
      </nav>
      <div class="flex items-center gap-1.5 sm:gap-2">
        <button
          type="button"
          class="text-xs px-2.5 py-1.5 rounded-full font-semibold text-white/85 hover:text-white transition-all"
          style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12)"
          :title="bi('Switch to English UI', '切换为中文界面')"
          @click="toggleLocale"
        >
          {{ locale === "zh" ? "EN" : "中" }}
        </button>
        <button
          type="button"
          class="text-xs px-2.5 py-1.5 rounded-full font-medium transition-all"
          :class="guestNickname ? 'text-cyan-200' : 'text-white/75 hover:text-white'"
          :style="
            guestNickname
              ? 'background: rgba(34,211,238,0.16); border: 1px solid rgba(34,211,238,0.35)'
              : 'background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)'
          "
          :title="bi('设置我的点歌署名', 'Set your display name')"
          @click="openNickModal"
        >
          🎤 {{ guestNickname || bi("设昵称", "Name") }}
        </button>
        <button
          type="button"
          class="text-xs px-2.5 py-1.5 rounded-full font-medium text-white/85 hover:text-white transition-all"
          style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1)"
          :title="bi('提交问题或改进建议', 'Send feedback')"
          @click="openFeedbackModal"
        >
          💬 {{ bi("反馈", "Feedback") }}
        </button>
        <button
          type="button"
          class="text-xs px-2.5 py-1.5 rounded-full font-medium text-white/90 hover:text-white transition-all"
          style="background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.12)"
          @click="qrModalOpen = true"
        >
          📱 {{ bi("扫码点歌", "QR") }}
        </button>
        <button v-if="roomEnabled" class="text-xs text-muted px-2 py-2" @click="leaveRoom">{{ bi("退出房间", "Leave") }}</button>
      </div>
    </header>

    <!-- Guest nickname modal -->
    <div
      v-if="nickModalOpen"
      class="fixed inset-0 z-50 bg-black/75 backdrop-blur-md grid place-items-center p-4"
      @click.self="nickModalOpen = false"
    >
      <div class="card w-full max-w-xs p-5 space-y-3">
        <div class="font-semibold text-base">{{ bi("设置你的点歌署名", "Set Your Display Name") }}</div>
        <p class="text-xs text-white/60">{{ bi("点歌、发弹幕或撒花互动时都会显示你的名字", "Shown when you request songs, send danmaku, or react") }}</p>
        <input
          v-model="nickInput"
          type="text"
          maxlength="16"
          :placeholder="bi('例如：小明 / 麦霸', 'e.g. Alex / Diva')"
          class="input w-full"
          @keyup.enter="saveNickModal"
        />
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 py-2 rounded-full text-xs bg-white/5 border border-white/10 text-white/75"
            @click="nickModalOpen = false"
          >
            {{ bi("取消", "Cancel") }}
          </button>
          <button
            type="button"
            class="btn-primary flex-1 py-2 text-xs font-semibold"
            @click="saveNickModal"
          >
            {{ bi("保存", "Save") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Feedback modal -->
    <div
      v-if="feedbackModalOpen"
      class="fixed inset-0 z-50 bg-black/75 backdrop-blur-md grid place-items-center p-4"
      @click.self="feedbackModalOpen = false"
    >
      <div class="card w-full max-w-sm p-5 space-y-3">
        <div class="flex items-center justify-between">
          <div class="font-semibold text-base">💬 {{ bi("提交使用反馈", "Send Feedback") }}</div>
          <button type="button" class="text-xs text-white/55 hover:text-white" @click="feedbackModalOpen = false">
            {{ bi("关闭", "Close") }}
          </button>
        </div>
        <div
          v-if="feedbackSong.title"
          class="text-[11px] px-2.5 py-1.5 rounded-xl bg-white/5 border border-white/10 text-cyan-200/90 truncate"
        >
          {{ bi("关联当前歌曲：", "Current song: ") }}{{ feedbackSong.title }}
        </div>
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="cat in FEEDBACK_CATEGORIES"
            :key="cat.id"
            type="button"
            class="px-2.5 py-1 rounded-full text-xs transition-all"
            :class="
              feedbackCategory === cat.id
                ? 'bg-cyan-500/25 text-cyan-100 border border-cyan-400/45 font-medium'
                : 'bg-white/5 text-white/70 border border-white/10 hover:text-white'
            "
            @click="feedbackCategory = cat.id"
          >
            {{ cat.label }}
          </button>
        </div>
        <textarea
          v-model="feedbackText"
          rows="4"
          maxlength="2000"
          :placeholder="bi('说说哪首歌有问题、卡顿/破音还是缺少什么功能，我们会直接记录在服务器上...', 'Tell us about audio glitches, lyrics issues, or feature ideas...')"
          class="w-full rounded-xl p-2.5 text-xs bg-black/35 border border-white/15 text-white placeholder-white/40 focus:outline-none focus:border-cyan-400/50 resize-y"
        ></textarea>
        <div v-if="feedbackErr" class="text-xs text-rose-400">{{ feedbackErr }}</div>
        <div v-if="feedbackSentOk" class="text-xs text-emerald-300 font-medium">
          ✓ {{ bi("已记录到服务器，感谢你的反馈！", "Saved to server, thank you!") }}
        </div>
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 py-2 rounded-full text-xs bg-white/5 border border-white/10 text-white/75"
            @click="feedbackModalOpen = false"
          >
            {{ bi("取消", "Cancel") }}
          </button>
          <button
            type="button"
            class="btn-primary flex-1 py-2 text-xs font-semibold"
            :disabled="feedbackSending || !feedbackText.trim()"
            @click="submitFeedbackForm"
          >
            {{ feedbackSending ? bi("发送中...", "Sending...") : bi("提交反馈", "Submit") }}
          </button>
        </div>
      </div>
    </div>

    <!-- Global QR code modal so anyone can bring up the phone QR from any page -->
    <div
      v-if="qrModalOpen"
      class="fixed inset-0 z-50 bg-black/75 backdrop-blur-md grid place-items-center p-4"
      @click.self="qrModalOpen = false"
    >
      <div class="w-full max-w-sm space-y-3">
        <QrPanel size="hero" />
        <button
          type="button"
          class="w-full py-2.5 rounded-full text-sm font-medium text-white/85"
          style="background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.12)"
          @click="qrModalOpen = false"
        >
          {{ bi("关闭", "Close") }}
        </button>
      </div>
    </div>

    <div v-if="playbackError" role="alert" class="bg-rose-950 text-rose-100 px-4 py-3 text-sm flex justify-between gap-3">
      <span>{{ playbackError }}</span>
      <button :aria-label="bi('关闭播放提示', 'Dismiss alert')" @click="playbackError = ''">{{ bi("关闭", "Close") }}</button>
    </div>

    <main
      class="flex-1 overflow-y-auto"
      :class="isTv ? '' : isPhoneTabRoute ? 'pb-32' : 'pb-4'"
    >
      <RouterView v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </RouterView>
    </main>

    <!-- Phone-only: mini player above tab bar when on a phone-tab route -->
    <MiniPlayer v-if="isPhoneTabRoute" />

    <!-- Phone tab bar: only on the three phone-driven routes. Glass
         surface lifted slightly off the bottom so it floats. -->
    <nav
      v-if="isPhoneTabRoute"
      class="fixed bottom-0 left-0 right-0 z-40 px-3 pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-2"
    >
      <div
        class="glass-bar border rounded-2xl flex items-stretch shadow-deep"
      >
        <RouterLink to="/search" class="tab" :class="{ active: tab === 'search' }">
          <span class="tab-icon">🔍</span><span>{{ bi("搜歌", "Search") }}</span>
          <span
            v-if="tab === 'search'"
            class="absolute top-0 left-1/2 -translate-x-1/2 w-8 h-0.5 rounded-full"
            style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
          ></span>
        </RouterLink>
        <RouterLink to="/queue" class="tab" :class="{ active: tab === 'queue' }">
          <span class="tab-icon">📋</span><span>{{ bi("已点", "Queue") }}</span>
          <span
            v-if="tab === 'queue'"
            class="absolute top-0 left-1/2 -translate-x-1/2 w-8 h-0.5 rounded-full"
            style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
          ></span>
        </RouterLink>
        <RouterLink to="/now" class="tab" :class="{ active: tab === 'now' }">
          <span class="tab-icon">🎤</span><span>{{ bi("播放", "Remote") }}</span>
          <span
            v-if="tab === 'now'"
            class="absolute top-0 left-1/2 -translate-x-1/2 w-8 h-0.5 rounded-full"
            style="background: linear-gradient(90deg, #ff2e6b, #d946ef)"
          ></span>
        </RouterLink>
      </div>
    </nav>
  </div>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease-out;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
@keyframes ktv-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.ktv-spin {
  animation: ktv-spin 6s linear infinite;
}
</style>
