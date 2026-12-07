/* CastHub 控制台前端（原生 JS，无构建步骤） */
(function () {
  "use strict";

  const state = {
    devices: [],
    history: [],
    queues: {},
    selectedDeviceId: null,
    files: [],
    filesOffset: 0,
    filesTotal: 0,
    searchQuery: "",
    searchTruncated: false,
    searchDebounceTimer: null,
    filesRequestToken: 0,
    currentPath: "",
    showFullFileNames: false,
    tvStatus: null,
    currentTitle: "",
    castingDeviceId: null,
    preparingCasts: {},
    subtitleLists: {},
    subtitleWaiters: {},
    audioLists: {},
    audioWaiters: {},
    subtitleDialog: null,
    subtitleDialogToken: 0,
    pairingDialog: null,
    ws: null,
    reconnectTimer: null,
    draggingSeek: false,
    draggingVolume: false,
    volumeSendTimer: null,
    lastVolumeSentAt: 0,
    consoleToken: "",
    authenticated: false,
    desktopUpdateBusy: false,
    activeTab: "cast",
    tvDesktop: null,
    tvDesktopRequested: false,
    tvDesktopBusy: false,
    tvDesktopInstalled: {},
    tvDesktopInstalledPending: null,
    tvDesktopAutoQueried: false,
    tvDesktopAppId: null,
    tvDesktopVariantId: null,
    tvDesktopResultGuide: null,
    tvDesktopResultTip: null,
    networkSettings: null,
    networkSettingsBusy: false,
    isMultiRoot: false,
    mediaRoots: [],
    offlineMediaRoots: [],
    mediaRootsLoaded: false,
    mediaRootsBusy: false,
    mediaRootsRequestToken: 0,
  };

  const tokenFromHash = new URLSearchParams(location.hash.replace(/^#/, "")).get("token");
  const tokenFromQuery = new URLSearchParams(location.search).get("token");
  const incomingToken = tokenFromHash || tokenFromQuery;
  if (incomingToken) {
    state.consoleToken = incomingToken;
    try {
      localStorage.setItem("casthub-token", incomingToken);
    } catch (error) {
      /* ignore */
    }
    try {
      history.replaceState(null, "", location.pathname);
    } catch (error) {
      /* ignore */
    }
  } else {
    try {
      state.consoleToken = localStorage.getItem("casthub-token") || "";
    } catch (error) {
      /* ignore */
    }
  }

  const els = {
    authGate: document.getElementById("authGate"),
    tabBtnCast: document.getElementById("tabBtnCast"),
    tabBtnTvAssistant: document.getElementById("tabBtnTvAssistant"),
    tabBtnSettings: document.getElementById("tabBtnSettings"),
    tabPaneCast: document.getElementById("tabPaneCast"),
    tabPaneTvAssistant: document.getElementById("tabPaneTvAssistant"),
    tabPaneSettings: document.getElementById("tabPaneSettings"),
    settingsTabDot: document.getElementById("settingsTabDot"),
    consoleTokenInput: document.getElementById("consoleToken"),
    connectBtn: document.getElementById("connectBtn"),
    authError: document.getElementById("authError"),
    loadMoreBtn: document.getElementById("loadMoreBtn"),
    connState: document.getElementById("connState"),
    deviceAddress: document.getElementById("deviceAddress"),
    deviceToken: document.getElementById("deviceToken"),
    addDeviceBtn: document.getElementById("addDeviceBtn"),
    refreshDevicesBtn: document.getElementById("refreshDevicesBtn"),
    deviceList: document.getElementById("deviceList"),
    historyList: document.getElementById("historyList"),
    clearHistoryBtn: document.getElementById("clearHistoryBtn"),
    dlnaBanner: document.getElementById("dlnaBanner"),
    breadcrumb: document.getElementById("breadcrumb"),
    fileSearchInput: document.getElementById("fileSearchInput"),
    fileSearchClearBtn: document.getElementById("fileSearchClearBtn"),
    fileSearchHint: document.getElementById("fileSearchHint"),
    fileList: document.getElementById("fileList"),
    toggleFileNamesBtn: document.getElementById("toggleFileNamesBtn"),
    playerTitle: document.getElementById("playerTitle"),
    stateBadge: document.getElementById("stateBadge"),
    castPreparingHint: document.getElementById("castPreparingHint"),
    seekSlider: document.getElementById("seekSlider"),
    positionText: document.getElementById("positionText"),
    durationText: document.getElementById("durationText"),
    toggleBtn: document.getElementById("toggleBtn"),
    stopBtn: document.getElementById("stopBtn"),
    volumeBlock: document.getElementById("volumeBlock"),
    volumeSlider: document.getElementById("volumeSlider"),
    volumeValue: document.getElementById("volumeValue"),
    volumeHint: document.getElementById("volumeHint"),
    dlnaOptions: document.getElementById("dlnaOptions"),
    dlnaSubtitleMode: document.getElementById("dlnaSubtitleMode"),
    subtitleDialog: document.getElementById("subtitleDialog"),
    subtitleDialogFile: document.getElementById("subtitleDialogFile"),
    subtitleDialogAudioList: document.getElementById("subtitleDialogAudioList"),
    subtitleDialogList: document.getElementById("subtitleDialogList"),
    subtitleDialogHint: document.getElementById("subtitleDialogHint"),
    subtitleDialogCancel: document.getElementById("subtitleDialogCancel"),
    subtitleDialogCast: document.getElementById("subtitleDialogCast"),
    pairingDialog: document.getElementById("pairingDialog"),
    pairingDialogDevice: document.getElementById("pairingDialogDevice"),
    pairingDialogToken: document.getElementById("pairingDialogToken"),
    pairingDialogHint: document.getElementById("pairingDialogHint"),
    pairingDialogCancel: document.getElementById("pairingDialogCancel"),
    pairingDialogSubmit: document.getElementById("pairingDialogSubmit"),
    queueTitle: document.getElementById("queueTitle"),
    queueStatus: document.getElementById("queueStatus"),
    queueList: document.getElementById("queueList"),
    queuePlayBtn: document.getElementById("queuePlayBtn"),
    queueClearBtn: document.getElementById("queueClearBtn"),
    desktopSettingsPanel: document.getElementById("desktopSettingsPanel"),
    desktopVersion: document.getElementById("desktopVersion"),
    autoStartToggle: document.getElementById("autoStartToggle"),
    desktopCheckUpdatesBtn: document.getElementById("desktopCheckUpdatesBtn"),
    desktopInstallUpdateBtn: document.getElementById("desktopInstallUpdateBtn"),
    updateStatus: document.getElementById("updateStatus"),
    networkSettingsPanel: document.getElementById("networkSettingsPanel"),
    networkEnvHint: document.getElementById("networkEnvHint"),
    networkProxy: document.getElementById("networkProxy"),
    networkGithubMirror: document.getElementById("networkGithubMirror"),
    networkCatalogUrl: document.getElementById("networkCatalogUrl"),
    networkGithubToken: document.getElementById("networkGithubToken"),
    networkClearGithubToken: document.getElementById("networkClearGithubToken"),
    networkSaveBtn: document.getElementById("networkSaveBtn"),
    networkSettingsStatus: document.getElementById("networkSettingsStatus"),
    mediaRootsPanel: document.getElementById("mediaRootsPanel"),
    mediaRootsList: document.getElementById("mediaRootsList"),
    mediaRootsStatus: document.getElementById("mediaRootsStatus"),
    mediaRootsRefreshBtn: document.getElementById("mediaRootsRefreshBtn"),
    tvDesktopLoading: document.getElementById("tvDesktopLoading"),
    tvDesktopPanel: document.getElementById("tvDesktopPanel"),
    tvDesktopAdbStatus: document.getElementById("tvDesktopAdbStatus"),
    tvDesktopIntro: document.getElementById("tvDesktopIntro"),
    tvDesktopApp: document.getElementById("tvDesktopApp"),
    tvDesktopCatalogHint: document.getElementById("tvDesktopCatalogHint"),
    tvDesktopVariantRow: document.getElementById("tvDesktopVariantRow"),
    tvDesktopVariant: document.getElementById("tvDesktopVariant"),
    tvDesktopAppNotice: document.getElementById("tvDesktopAppNotice"),
    tvDesktopFooterHint: document.getElementById("tvDesktopFooterHint"),
    tvDesktopDevice: document.getElementById("tvDesktopDevice"),
    tvDesktopMeta: document.getElementById("tvDesktopMeta"),
    tvDesktopBrandTip: document.getElementById("tvDesktopBrandTip"),
    tvDesktopGuide: document.getElementById("tvDesktopGuide"),
    tvDesktopMultiscreenBtn: document.getElementById("tvDesktopMultiscreenBtn"),
    tvDesktopInstallBtn: document.getElementById("tvDesktopInstallBtn"),
    tvDesktopUninstallBtn: document.getElementById("tvDesktopUninstallBtn"),
    tvDesktopProgress: document.getElementById("tvDesktopProgress"),
    tvDesktopStatus: document.getElementById("tvDesktopStatus"),
    tvDesktopStepsWrap: document.getElementById("tvDesktopStepsWrap"),
    tvDesktopSteps: document.getElementById("tvDesktopSteps"),
    tvDesktopCustomUrl: document.getElementById("tvDesktopCustomUrl"),
    tvDesktopCopyRestoreBtn: document.getElementById("tvDesktopCopyRestoreBtn"),
    tvDesktopLauncherRestoreWrap: document.getElementById("tvDesktopLauncherRestoreWrap"),
    tvDesktopPlatformToolsBtn: document.getElementById("tvDesktopPlatformToolsBtn"),
    tvDesktopRefreshBtn: document.getElementById("tvDesktopRefreshBtn"),
    toast: document.getElementById("toast"),
  };

  let toastTimer = null;
  let refreshDevicesTimer = null;
  function showToast(message, isError) {
    els.toast.textContent = message;
    els.toast.className = "show" + (isError ? " error" : "");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.className = "";
    }, 3200);
  }

  function finishDevicesRefresh(reconnecting) {
    if (refreshDevicesTimer) {
      clearTimeout(refreshDevicesTimer);
      refreshDevicesTimer = null;
    }
    els.refreshDevicesBtn.disabled = false;
    if (reconnecting > 0) {
      showToast("已发起重连：" + reconnecting + " 台离线电视");
    } else {
      showToast("设备列表已刷新");
    }
  }

  function showAuthGate(message) {
    state.authenticated = false;
    els.authGate.hidden = false;
    els.authError.textContent = message || "";
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function hideAuthGate() {
    els.authGate.hidden = true;
    els.authError.textContent = "";
  }

  function connectWs() {
    if (!state.consoleToken) {
      showAuthGate("");
      return;
    }
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(
      protocol + "//" + location.host + "/console?token=" + encodeURIComponent(state.consoleToken),
    );
    state.ws = ws;

    ws.onopen = function () {
      state.authenticated = true;
      hideAuthGate();
      els.connState.textContent = "已连接中枢";
      els.connState.className = "conn-state ok";
      state.tvDesktopRequested = false;
      state.tvDesktopInstalled = {};
      state.tvDesktopInstalledPending = null;
      state.tvDesktopAutoQueried = false;
      requestNetworkSettings();
      // 电视助手按需懒加载：默认停留在投屏页时不发起 ADB / 版本探测。
      if (state.activeTab === "tv-assistant") {
        state.tvDesktopRequested = true;
        requestTvDesktopInfo(false);
      }
    };
    ws.onclose = function (event) {
      clearAllPreparingCasts();
      if (event.code === 1008 && event.reason === "unauthorized") {
        state.ws = null;
        showAuthGate("访问令牌无效或已过期，请重新输入。");
        els.connState.textContent = "需要访问令牌";
        els.connState.className = "conn-state bad";
        return;
      }
      if (event.code === 1013) {
        els.connState.textContent = "连接数过多，稍后重试…";
        els.connState.className = "conn-state bad";
        if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(connectWs, 5000);
        return;
      }
      els.connState.textContent = "中枢连接断开，2 秒后重连…";
      els.connState.className = "conn-state bad";
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connectWs, 2000);
    };
    ws.onerror = function () {
      els.connState.textContent = "中枢连接异常";
      els.connState.className = "conn-state bad";
    };
    ws.onmessage = function (event) {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      handleMessage(msg);
    };
  }

  function switchTab(tabName) {
    const allowed = { cast: true, "tv-assistant": true, settings: true };
    const next = allowed[tabName] ? tabName : "cast";
    state.activeTab = next;
    [
      { name: "cast", btn: els.tabBtnCast, pane: els.tabPaneCast },
      { name: "tv-assistant", btn: els.tabBtnTvAssistant, pane: els.tabPaneTvAssistant },
      { name: "settings", btn: els.tabBtnSettings, pane: els.tabPaneSettings },
    ].forEach(function (tab) {
      const active = tab.name === next;
      tab.pane.hidden = !active;
      tab.btn.classList.toggle("active", active);
      tab.btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (next === "tv-assistant" && state.authenticated && !state.tvDesktopRequested) {
      state.tvDesktopRequested = true;
      if (!state.tvDesktop) {
        els.tvDesktopLoading.textContent = "正在加载电视助手信息…";
        els.tvDesktopLoading.hidden = false;
      }
      requestTvDesktopInfo(false);
    }
    if (next === "settings") loadMediaRoots(false);
  }

  function send(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    showToast("尚未连接中枢", true);
    return false;
  }

  function clearPreparingCast(deviceId, skipRender) {
    const preparing = state.preparingCasts[deviceId];
    if (!preparing) return;
    if (preparing.timer) clearTimeout(preparing.timer);
    delete state.preparingCasts[deviceId];
    if (!skipRender) renderControls();
  }

  function clearAllPreparingCasts() {
    const deviceIds = Object.keys(state.preparingCasts);
    if (!deviceIds.length) return;
    deviceIds.forEach(function (deviceId) {
      clearPreparingCast(deviceId, true);
    });
    renderControls();
  }

  function setPreparingCast(deviceId, title) {
    clearPreparingCast(deviceId, true);
    const timer = setTimeout(function () {
      const current = state.preparingCasts[deviceId];
      if (!current || current.timer !== timer) return;
      delete state.preparingCasts[deviceId];
      renderControls();
    }, 60000);
    state.preparingCasts[deviceId] = { title: title, timer: timer };
  }

  function handleMessage(msg) {
    if (msg.type === "history") {
      state.history = Array.isArray(msg.list) ? msg.list : [];
      renderHistory();
      if (state.files.length) renderFiles();
      return;
    }
    if (msg.type === "subtitles") {
      const key = normalizePath(msg.path);
      state.subtitleLists[key] = msg.list && typeof msg.list === "object" ? msg.list : { tracks: [] };
      const waiters = state.subtitleWaiters[key];
      delete state.subtitleWaiters[key];
      if (waiters) {
        waiters.forEach(function (resolve) {
          resolve(state.subtitleLists[key]);
        });
      }
      return;
    }
    if (msg.type === "audioTracks") {
      const key = normalizePath(msg.path);
      state.audioLists[key] = msg.list && typeof msg.list === "object" ? msg.list : { tracks: [] };
      const waiters = state.audioWaiters[key];
      delete state.audioWaiters[key];
      if (waiters) {
        waiters.forEach(function (resolve) {
          resolve(state.audioLists[key]);
        });
      }
      return;
    }
    if (msg.type === "devicesRefreshed") {
      finishDevicesRefresh(Number(msg.reconnecting) || 0);
      return;
    }
    if (msg.type === "devices") {
      state.devices = Array.isArray(msg.list) ? msg.list : [];
      Object.keys(state.preparingCasts).forEach(function (deviceId) {
        const preparing = state.preparingCasts[deviceId];
        const device = state.devices.find(function (d) {
          return d.id === deviceId;
        });
        if (preparing && device && device.playback && device.playback.title === preparing.title) {
          clearPreparingCast(deviceId, true);
        }
      });
      const activeCasting = state.devices.find(function (d) {
        return d.playback;
      });
      state.castingDeviceId = activeCasting ? activeCasting.id : null;
      if (
        !state.devices.some(function (d) {
          return d.id === state.selectedDeviceId;
        })
      ) {
        const firstOnline = state.devices.find(function (d) {
          return d.online;
        });
        state.selectedDeviceId = firstOnline ? firstOnline.id : state.devices[0] ? state.devices[0].id : null;
        state.tvStatus = null;
      }
      if (
        state.castingDeviceId &&
        !state.devices.some(function (d) {
          return d.id === state.castingDeviceId;
        })
      ) {
        state.castingDeviceId = null;
      }
      if (state.pairingDialog) {
        const pairingDevice = state.devices.find(function (d) {
          return d.id === state.pairingDialog.deviceId;
        });
        if (!pairingDevice || pairingDevice.online) closePairingDialog();
      }
      renderDevices();
      renderControls();
      updateDlnaBanner();
      renderQueue();
      if (state.files.length) renderFiles();
      return;
    }
    if (msg.type === "tvStatus") {
      if (msg.deviceId === state.selectedDeviceId) {
        state.tvStatus = msg;
        const selected = state.devices.find(function (d) {
          return d.id === state.selectedDeviceId;
        });
        if (msg.state === "idle" && selected && selected.id === state.castingDeviceId && !selected.playback) {
          state.currentTitle = "";
        }
        renderControls();
      }
      return;
    }
    if (msg.type === "queue") {
      if (msg.deviceId) state.queues[msg.deviceId] = msg.queue;
      renderQueue();
      return;
    }
    if (msg.type === "networkSettings") {
      applyNetworkSettings(msg.settings);
      if (msg.saved) {
        state.networkSettingsBusy = false;
        els.networkSaveBtn.disabled = false;
        setNetworkSettingsStatus("已保存", false);
        showToast("网络设置已保存");
      }
      return;
    }
    if (msg.type === "desktopInfo") {
      applyTvDesktopInfo(msg);
      return;
    }
    if (msg.type === "desktopProgress") {
      applyTvDesktopProgress(msg);
      return;
    }
    if (msg.type === "desktopResult") {
      state.tvDesktopBusy = false;
      state.tvDesktop = null;
      state.tvDesktopInstalled = {};
      state.tvDesktopInstalledPending = null;
      state.tvDesktopAutoQueried = false;
      state.tvDesktopResultGuide = msg.installGuide || null;
      state.tvDesktopResultTip = msg.brandTip || null;
      renderTvDesktopResult(msg);
      requestTvDesktopInfo(false);
      return;
    }
    if (msg.type === "error") {
      if (state.tvDesktopBusy) {
        state.tvDesktopBusy = false;
        setTvDesktopStatus(msg.message || "未知错误", true);
        setTvDesktopProgress(null);
        renderTvDesktop();
      }
      if (!state.tvDesktop && state.tvDesktopRequested) {
        state.tvDesktopRequested = false;
        els.tvDesktopLoading.textContent = "电视助手信息加载失败：" + (msg.message || "未知错误");
        els.tvDesktopLoading.hidden = false;
      }
      if (state.networkSettingsBusy) {
        state.networkSettingsBusy = false;
        els.networkSaveBtn.disabled = false;
        setNetworkSettingsStatus(msg.message || "保存失败", true);
      }
      clearAllPreparingCasts();
      showToast(msg.message || "未知错误", true);
    }
  }

  function normalizePath(value) {
    return String(value || "").replace(/\\/g, "/");
  }

  function historyForFile(entry) {
    const target = normalizePath(entry.path).replace(/^\/+/, "");
    if (!target) return null;
    for (let i = 0; i < state.history.length; i += 1) {
      const item = state.history[i];
      if (typeof item.relPath === "string") {
        if (normalizePath(item.relPath).replace(/^\/+/, "") === target) return item;
        continue;
      }
      if (item.relPath === null) continue;
      const candidate = normalizePath(item.path);
      if (candidate === target || candidate.endsWith("/" + target)) return item;
    }
    return null;
  }

  function historyPercent(entry) {
    const duration = Math.max(0, Number(entry.durationMs) || 0);
    const position = Math.max(0, Number(entry.positionMs) || 0);
    if (duration <= 0) return 0;
    return Math.min(100, Math.round((position / duration) * 100));
  }

  function historyCompleted(entry) {
    return Number(entry.positionMs) < 5000 && Number(entry.playCount) >= 2;
  }

  function formatUpdatedAt(value) {
    const date = new Date(Number(value) || 0);
    if (!isFinite(date.getTime())) return "-";
    return date.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function castFile(entry, resume) {
    if (!state.selectedDeviceId) {
      showToast("请先添加并选择一台电视", true);
      return;
    }
    const selected = state.devices.find(function (d) {
      return d.id === state.selectedDeviceId;
    });
    if (!selected) {
      showToast("请先添加并选择一台电视", true);
      return;
    }
    openSubtitleDialog(entry, !!resume);
  }

  function requestSubtitleTracks(filePath) {
    const key = normalizePath(filePath);
    if (Object.prototype.hasOwnProperty.call(state.subtitleLists, key)) {
      return Promise.resolve(state.subtitleLists[key]);
    }
    return new Promise(function (resolve) {
      let waiters = state.subtitleWaiters[key];
      if (!waiters) {
        waiters = [];
        state.subtitleWaiters[key] = waiters;
      }
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        const list = state.subtitleWaiters[key];
        if (list) {
          const index = list.indexOf(finish);
          if (index >= 0) list.splice(index, 1);
          if (!list.length) delete state.subtitleWaiters[key];
        }
        resolve(value);
      }
      waiters.push(finish);
      if (!send({ type: "getSubtitles", path: filePath })) {
        finish(null);
        return;
      }
      setTimeout(function () {
        finish(null);
      }, 30000);
    });
  }

  function requestAudioTracks(filePath) {
    const key = normalizePath(filePath);
    if (Object.prototype.hasOwnProperty.call(state.audioLists, key)) {
      return Promise.resolve(state.audioLists[key]);
    }
    return new Promise(function (resolve) {
      let waiters = state.audioWaiters[key];
      if (!waiters) {
        waiters = [];
        state.audioWaiters[key] = waiters;
      }
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        const list = state.audioWaiters[key];
        if (list) {
          const index = list.indexOf(finish);
          if (index >= 0) list.splice(index, 1);
          if (!list.length) delete state.audioWaiters[key];
        }
        resolve(value);
      }
      waiters.push(finish);
      if (!send({ type: "getAudioTracks", path: filePath })) {
        finish(null);
        return;
      }
      setTimeout(function () {
        finish(null);
      }, 30000);
    });
  }

  function closeSubtitleDialog() {
    state.subtitleDialog = null;
    state.subtitleDialogToken += 1;
    els.subtitleDialog.hidden = true;
  }

  function closePairingDialog() {
    state.pairingDialog = null;
    els.pairingDialog.hidden = true;
  }

  /** 只重新输入配对码：设备 id、播放历史与队列都保留。 */
  function openPairingDialog(deviceId) {
    const device = state.devices.find(function (d) {
      return d.id === deviceId;
    });
    if (!device || device.type === "dlna") return;
    state.pairingDialog = { deviceId: device.id };
    els.pairingDialogDevice.textContent = (device.deviceName || "电视") + " · " + device.address;
    els.pairingDialogToken.value = "";
    els.pairingDialogHint.textContent = device.pairingInvalid
      ? "电视端配对码已变化，旧配对码已失效。请输入电视屏幕当前显示的 6-8 位配对码。"
      : "输入电视屏幕当前显示的 6-8 位配对码。设备、播放历史和播放队列都会保留。";
    els.pairingDialog.hidden = false;
    setTimeout(function () {
      els.pairingDialogToken.focus();
    }, 0);
  }

  function submitPairingDialog() {
    const dialog = state.pairingDialog;
    if (!dialog) return;
    const token = els.pairingDialogToken.value.trim();
    if (!/^\d{6,8}$/.test(token)) {
      showToast("配对码必须是 6-8 位数字", true);
      return;
    }
    if (!send({ type: "updateDeviceToken", id: dialog.deviceId, token: token })) return;
    closePairingDialog();
    showToast("正在用新配对码重新连接电视…");
  }

  function renderSubtitleDialog(dialog, subtitleList, audioList) {
    const selected = state.devices.find(function (d) {
      return d.id === dialog.deviceId;
    });
    const isDlna = !!(selected && selected.type === "dlna");
    els.subtitleDialogList.innerHTML = "";
    els.subtitleDialogAudioList.innerHTML = "";

    function addOption(container, name, value, title, detail, disabled, checked) {
      const label = document.createElement("label");
      label.className = "subtitle-option" + (disabled ? " disabled" : "");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = name;
      input.value = value;
      input.disabled = !!disabled;
      input.checked = !!checked;
      const text = document.createElement("span");
      text.textContent = title;
      if (detail) {
        const line = document.createElement("span");
        line.className = "detail";
        line.textContent = detail;
        text.appendChild(line);
      }
      label.appendChild(input);
      label.appendChild(text);
      container.appendChild(label);
    }

    addOption(
      els.subtitleDialogAudioList,
      "audioTrack",
      "auto",
      "自动（推荐）",
      isDlna ? "由服务器保持原片音轨顺序，由电视选择" : "由电视选择默认音轨",
      false,
      true
    );
    const audioTracks = audioList && Array.isArray(audioList.tracks) ? audioList.tracks : [];
    audioTracks.forEach(function (track) {
      const supported = isDlna ? !!(track.supports && track.supports.dlna) : !!(track.supports && track.supports.app);
      const details = [];
      const reason = isDlna ? track.dlnaReason || track.reason : track.appReason || track.reason;
      if (reason) details.push(reason);
      if (!supported) details.push(isDlna ? "该音轨不能用于 DLNA 投屏" : "该音轨不能用于 APP 投屏");
      if (supported && track.id === audioList.autoTrackId) details.push("自动优选");
      addOption(
        els.subtitleDialogAudioList,
        "audioTrack",
        track.id,
        track.label || track.title || track.id,
        details.join(" · "),
        !supported,
        false
      );
    });
    if (!audioTracks.length) {
      addOption(
        els.subtitleDialogAudioList,
        "audioTrack",
        "auto",
        "未检测到可选音轨",
        audioList && audioList.warning ? audioList.warning : "将使用原片默认音轨",
        true,
        true
      );
    }

    addOption(
      els.subtitleDialogList,
      "subtitleTrack",
      "auto",
      "自动（推荐）",
      isDlna ? "由电视或服务器按默认规则选择" : "由电视选择默认字幕轨",
      false,
      true
    );
    addOption(els.subtitleDialogList, "subtitleTrack", "off", "关闭字幕", "本次投屏不显示字幕", false, false);
    const subtitleTracks = subtitleList && Array.isArray(subtitleList.tracks) ? subtitleList.tracks : [];
    subtitleTracks.forEach(function (track) {
      const supported = isDlna ? !!(track.supports && track.supports.dlna) : !!(track.supports && track.supports.app);
      const details = [];
      const reason = isDlna ? track.dlnaReason || track.reason : track.appReason || track.reason;
      if (reason) details.push(reason);
      if (!supported) details.push(isDlna ? "该字幕不能用于 DLNA 投屏" : "该字幕不能用于 APP 投屏");
      if (supported && track.id === subtitleList.autoTrackId) details.push("自动优选");
      addOption(
        els.subtitleDialogList,
        "subtitleTrack",
        track.id,
        track.label || track.title || track.id,
        details.join(" · "),
        !supported,
        false
      );
    });
    if (!subtitleTracks.length) {
      addOption(
        els.subtitleDialogList,
        "subtitleTrack",
        "auto",
        "未检测到字幕轨",
        subtitleList && subtitleList.warning ? subtitleList.warning : "本次投屏将不显示字幕",
        true,
        true
      );
    }

    const hints = [];
    if (audioList && audioList.warning) hints.push("音轨：" + audioList.warning);
    if (subtitleList && subtitleList.warning) hints.push("字幕：" + subtitleList.warning);
    els.subtitleDialogHint.textContent = hints.length
      ? hints.join(" ")
      : isDlna
        ? "音轨与字幕在投屏开始时生效，播放中不切换；DLNA 支持因电视厂商而异。"
        : "音轨与字幕在投屏开始时生效，播放中不切换。";
    els.subtitleDialogCast.textContent = dialog.mode === "queue" ? "加入队列" : "开始投屏";
    els.subtitleDialogCast.disabled = false;
  }

  function openSubtitleDialog(entry, resume, mode) {
    const dialog = { entry: entry, resume: !!resume, deviceId: state.selectedDeviceId, mode: mode || "cast" };
    state.subtitleDialog = dialog;
    // 上次选择过的轨道可能让弹窗停留在中间位置，重新打开时回到顶部。
    const card = els.subtitleDialog.querySelector(".subtitle-modal-card");
    if (card) card.scrollTop = 0;
    const token = ++state.subtitleDialogToken;
    els.subtitleDialogFile.textContent = entry.name;
    els.subtitleDialogAudioList.innerHTML = '<div class="hint" style="margin-top:0">正在检测内嵌音轨…</div>';
    els.subtitleDialogList.innerHTML = '<div class="hint" style="margin-top:0">正在检测内嵌 / 外挂字幕轨…</div>';
    els.subtitleDialogHint.textContent = "";
    els.subtitleDialogCast.disabled = true;
    els.subtitleDialog.hidden = false;
    Promise.all([requestSubtitleTracks(entry.path), requestAudioTracks(entry.path)]).then(function (results) {
      if (state.subtitleDialog !== dialog || state.subtitleDialogToken !== token) return;
      const subtitleList = results[0];
      const audioList = results[1];
      if (!subtitleList && !audioList) {
        closeSubtitleDialog();
        showToast("音轨和字幕检测失败，将按自动设置投屏", true);
        submitSubtitleChoice(dialog, "", "");
        return;
      }
      if (!subtitleList) showToast("字幕检测失败，将按自动字幕投屏", true);
      if (!audioList) showToast("音轨检测失败，将按自动音轨投屏", true);
      renderSubtitleDialog(dialog, subtitleList || { tracks: [] }, audioList || { tracks: [] });
    });
  }

  function confirmSubtitleDialog() {
    const dialog = state.subtitleDialog;
    if (!dialog) return;
    const subtitleChecked = els.subtitleDialogList.querySelector('input[name="subtitleTrack"]:checked');
    const audioChecked = els.subtitleDialogAudioList.querySelector('input[name="audioTrack"]:checked');
    const trackId = subtitleChecked ? subtitleChecked.value : "auto";
    const audioTrackId = audioChecked ? audioChecked.value : "auto";
    closeSubtitleDialog();
    submitSubtitleChoice(dialog, trackId, audioTrackId);
  }

  function submitSubtitleChoice(dialog, trackId, audioTrackId) {
    if (dialog.mode === "queue") {
      performQueueAdd(dialog.entry, trackId, dialog.deviceId, audioTrackId);
    } else {
      performCast(dialog.entry, dialog.resume, trackId, dialog.deviceId, audioTrackId);
    }
  }

  function performQueueAdd(entry, subtitleTrack, deviceId, audioTrack) {
    const targetDeviceId = deviceId || state.selectedDeviceId;
    if (!targetDeviceId) return;
    const payload = { type: "queueAdd", deviceId: targetDeviceId, path: entry.path };
    if (subtitleTrack === "off") {
      payload.subtitleMode = "off";
    } else if (subtitleTrack === "auto" || !subtitleTrack) {
      payload.subtitleMode = els.dlnaSubtitleMode.value;
    } else {
      payload.subtitleMode = "auto";
      payload.subtitleTrack = subtitleTrack;
    }
    if (audioTrack && audioTrack !== "auto") payload.audioTrack = audioTrack;
    send(payload);
  }

  function performCast(entry, resume, subtitleTrack, deviceId, audioTrack) {
    const targetDeviceId = deviceId || state.selectedDeviceId;
    if (!targetDeviceId) {
      showToast("请先添加并选择一台电视", true);
      return;
    }
    const selected = state.devices.find(function (d) {
      return d.id === targetDeviceId;
    });
    const payload = { type: "cast", deviceId: targetDeviceId, path: entry.path, resume: !!resume };
    if (subtitleTrack === "off") {
      payload.subtitleMode = "off";
    } else if (subtitleTrack === "auto") {
      // “自动”走用户设置的默认字幕模式（auto/server/off），而不是无条件 auto。
      if (selected && selected.type === "dlna") payload.subtitleMode = els.dlnaSubtitleMode.value;
    } else if (subtitleTrack) {
      payload.subtitleMode = "auto";
      payload.subtitleTrack = subtitleTrack;
    } else if (selected && selected.type === "dlna") {
      payload.subtitleMode = els.dlnaSubtitleMode.value;
    }
    if (audioTrack && audioTrack !== "auto") payload.audioTrack = audioTrack;
    if (send(payload)) {
      state.currentTitle = entry.name;
      els.playerTitle.textContent = entry.name;
      state.castingDeviceId = targetDeviceId;
      setPreparingCast(targetDeviceId, entry.name);
      updateDlnaBanner();
      renderControls();
    }
  }

  els.subtitleDialogCancel.addEventListener("click", closeSubtitleDialog);
  els.subtitleDialogCast.addEventListener("click", confirmSubtitleDialog);
  els.subtitleDialog.addEventListener("click", function (event) {
    if (event.target === els.subtitleDialog) closeSubtitleDialog();
  });
  els.pairingDialogCancel.addEventListener("click", closePairingDialog);
  els.pairingDialogSubmit.addEventListener("click", submitPairingDialog);
  els.pairingDialog.addEventListener("click", function (event) {
    if (event.target === els.pairingDialog) closePairingDialog();
  });
  els.pairingDialogToken.addEventListener("keydown", function (event) {
    if (event.key === "Enter") submitPairingDialog();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") return;
    if (!els.pairingDialog.hidden) closePairingDialog();
    else if (!els.subtitleDialog.hidden) closeSubtitleDialog();
  });

  function castHistory(entry, resume) {
    castFile({ name: entry.name, path: entry.path }, resume);
  }

  function sendVolume(value) {
    const deviceId = state.selectedDeviceId;
    if (!deviceId) return;
    const target = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    const now = Date.now();
    const elapsed = now - state.lastVolumeSentAt;
    if (elapsed >= 300) {
      state.lastVolumeSentAt = now;
      send({ type: "control", deviceId: deviceId, action: "volume", value: target });
      return;
    }
    if (state.volumeSendTimer) clearTimeout(state.volumeSendTimer);
    state.volumeSendTimer = setTimeout(function () {
      state.volumeSendTimer = null;
      state.lastVolumeSentAt = Date.now();
      send({ type: "control", deviceId: deviceId, action: "volume", value: target });
    }, 300 - elapsed);
  }

  function renderHistory() {
    els.historyList.innerHTML = "";
    els.clearHistoryBtn.disabled = !state.history.length;
    if (!state.history.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "暂无播放历史";
      els.historyList.appendChild(empty);
      return;
    }
    state.history.forEach(function (entry) {
      const row = document.createElement("div");
      row.className = "history-row";
      const main = document.createElement("div");
      main.className = "history-main";
      const name = document.createElement("span");
      name.className = "history-name";
      name.textContent = entry.name || entry.path;
      name.title = entry.path;
      const progress = document.createElement("span");
      progress.className = "history-progress";
      progress.textContent = historyCompleted(entry) ? "100% · 已看完" : historyPercent(entry) + "%";
      main.appendChild(name);
      main.appendChild(progress);
      const meta = document.createElement("div");
      meta.className = "history-meta";
      meta.textContent =
        "更新 " + formatUpdatedAt(entry.updatedAt) + " · 播放 " + (Number(entry.playCount) || 0) + " 次";
      const actions = document.createElement("div");
      actions.className = "history-actions";
      const continueBtn = document.createElement("button");
      continueBtn.textContent = "继续播放";
      continueBtn.addEventListener("click", function () {
        castHistory(entry, true);
      });
      const restartBtn = document.createElement("button");
      restartBtn.className = "secondary";
      restartBtn.textContent = "从头播放";
      restartBtn.addEventListener("click", function () {
        castHistory(entry, false);
      });
      const deleteBtn = document.createElement("button");
      deleteBtn.className = "danger";
      deleteBtn.textContent = "删除";
      deleteBtn.addEventListener("click", function () {
        send({ type: "deleteHistory", path: entry.path });
      });
      actions.appendChild(continueBtn);
      actions.appendChild(restartBtn);
      actions.appendChild(deleteBtn);
      row.appendChild(main);
      row.appendChild(meta);
      row.appendChild(actions);
      els.historyList.appendChild(row);
    });
  }

  function queueAudioLabel(item) {
    if (!item.audioTrack) return "自动音轨";
    const embedded = /^embedded:(\d+)$/.exec(item.audioTrack);
    if (embedded) return "内嵌音轨 " + embedded[1];
    return item.audioTrack;
  }

  function queueSubtitleLabel(item) {
    if (item.subtitleMode === "off") return "无字幕";
    if (item.subtitleTrack) {
      const embedded = /^embedded:(\d+)$/.exec(item.subtitleTrack);
      if (embedded) return "内嵌字幕 " + embedded[1];
      if (item.subtitleTrack.indexOf("external:") === 0) return "外挂字幕";
    }
    if (item.subtitleMode === "server") return "服务器字幕";
    return "自动字幕";
  }

  function renderQueue() {
    const selected = state.devices.find(function (d) {
      return d.id === state.selectedDeviceId;
    });
    // 队列对 DLNA 与 CastHub TV 同时开放；仅按能力标记给旧版电视端一个温和提示。
    const legacyTv = !!(
      selected &&
      selected.type === "casthub" &&
      (!Array.isArray(selected.capabilities) || selected.capabilities.indexOf("endReason") === -1)
    );
    const queue = selected ? state.queues[selected.id] : null;
    const items = queue && Array.isArray(queue.items) ? queue.items : [];
    els.queueTitle.textContent = "播放队列（" + items.length + "）";
    els.queueList.innerHTML = "";

    if (!selected) {
      els.queueStatus.textContent = "请先选择设备";
    } else if (!items.length) {
      els.queueStatus.textContent = "队列为空";
    } else if (queue.state === "completed") {
      els.queueStatus.textContent = "队列已完成";
    } else if (queue.state === "playing" || queue.state === "switching") {
      els.queueStatus.textContent = "正在播放 " + (queue.currentIndex + 1) + "/" + items.length;
    } else if (queue.state === "paused") {
      els.queueStatus.textContent = "队列已暂停（第 " + (queue.currentIndex + 1) + "/" + items.length + " 项）";
    } else {
      els.queueStatus.textContent = "队列待播放";
    }
    if (queue && queue.error) els.queueStatus.textContent += " · " + queue.error;
    if (selected && legacyTv) els.queueStatus.textContent += " · 电视端版本较旧，建议更新以获得无缝连播";

    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "还没有节目，点击视频行的“加入队列”";
      els.queueList.appendChild(empty);
    } else {
      items.forEach(function (item, index) {
        const row = document.createElement("div");
        row.className = "queue-item" + (queue.currentIndex === index ? " active" : "");
        const idx = document.createElement("span");
        idx.className = "queue-index";
        idx.textContent = String(index + 1);
        const name = document.createElement("span");
        name.className = "queue-name";
        const displayName = item.name || item.path || "";
        const subtitleLabel = queueSubtitleLabel(item);
        const audioLabel = queueAudioLabel(item);
        name.textContent = displayName + "（" + audioLabel + " · " + subtitleLabel + "）";
        name.title = displayName + " · " + audioLabel + " · " + subtitleLabel;
        const removeBtn = document.createElement("button");
        removeBtn.className = "secondary";
        removeBtn.textContent = "移除";
        const isCurrent = queue.currentIndex === index && (queue.state === "playing" || queue.state === "switching");
        removeBtn.disabled = isCurrent;
        if (isCurrent) removeBtn.title = "当前播放项不允许移除，请先停止播放";
        removeBtn.addEventListener("click", function () {
          send({ type: "queueRemove", deviceId: selected.id, index: index });
        });
        row.appendChild(idx);
        row.appendChild(name);
        row.appendChild(removeBtn);
        els.queueList.appendChild(row);
      });
    }

    els.queuePlayBtn.disabled =
      !selected || !items.length || !queue || queue.state === "playing" || queue.state === "switching";
    els.queuePlayBtn.textContent =
      queue && queue.state === "paused" ? "继续队列" : queue && queue.state === "completed" ? "重新播放" : "开始播放";
    els.queueClearBtn.disabled = !selected || !items.length;
  }

  function renderDevices() {
    if (!state.devices.length) {
      els.deviceList.innerHTML = '<div class="empty">尚未添加设备</div>';
      return;
    }
    els.deviceList.innerHTML = "";
    state.devices.forEach(function (device) {
      const isDlna = device.type === "dlna";
      const isCasting = !!device.playback;
      const pairingInvalid = !isDlna && !!device.pairingInvalid;
      const statusText = isCasting
        ? device.online
          ? "投屏中"
          : "投屏中设备离线"
        : pairingInvalid
          ? "配对码已失效"
          : device.online
            ? "在线"
            : "离线";
      const dotClass = isCasting
        ? "dot casting" + (device.online ? "" : " offline")
        : pairingInvalid
          ? "dot invalid"
          : device.online
            ? "dot online"
            : "dot";
      const row = document.createElement("div");
      row.className = "device" + (device.id === state.selectedDeviceId ? " active" : "");
      const removeButton = isDlna
        ? "<span>自动发现</span>"
        : '<button class="danger" data-remove="' + escapeHtml(device.id) + '">移除</button>';
      const pairingButton =
        !isDlna && !device.online
          ? '<button class="secondary" data-pairing="' + escapeHtml(device.id) + '">重新配对</button>'
          : "";
      // 配对码失效时“重连”只会再用旧码失败，直接引导用户输入电视上的新码。
      const reconnectButton =
        !isDlna && !device.online && !pairingInvalid
          ? '<button class="secondary" data-reconnect="' + escapeHtml(device.id) + '">重连</button>'
          : "";
      row.innerHTML =
        '<div><span class="badge ' +
        (isDlna ? "dlna" : "app") +
        '">' +
        (isDlna ? "DLNA" : "App") +
        "</span>" +
        '<span class="name">' +
        escapeHtml(device.deviceName || (isDlna ? "DLNA 设备" : "电视")) +
        "</span></div>" +
        '<div class="addr">' +
        escapeHtml(device.address) +
        "</div>" +
        '<div class="meta"><span><span class="' +
        dotClass +
        '"></span>' +
        statusText +
        "</span>" +
        '<span class="device-actions">' +
        pairingButton +
        reconnectButton +
        removeButton +
        "</span></div>";
      row.addEventListener("click", function (event) {
        if (
          event.target &&
          (event.target.getAttribute("data-remove") ||
            event.target.getAttribute("data-reconnect") ||
            event.target.getAttribute("data-pairing"))
        ) {
          return;
        }
        state.selectedDeviceId = device.id;
        state.tvStatus = null;
        renderDevices();
        renderControls();
        updateDlnaBanner();
        renderQueue();
        renderFiles();
      });
      els.deviceList.appendChild(row);
    });
    Array.prototype.forEach.call(els.deviceList.querySelectorAll("[data-remove]"), function (btn) {
      btn.addEventListener("click", function (event) {
        event.stopPropagation();
        send({ type: "removeDevice", id: btn.getAttribute("data-remove") });
      });
    });
    Array.prototype.forEach.call(els.deviceList.querySelectorAll("[data-reconnect]"), function (btn) {
      btn.addEventListener("click", function (event) {
        event.stopPropagation();
        showToast("正在重连电视…");
        send({ type: "reconnectDevice", id: btn.getAttribute("data-reconnect") });
      });
    });
    Array.prototype.forEach.call(els.deviceList.querySelectorAll("[data-pairing]"), function (btn) {
      btn.addEventListener("click", function (event) {
        event.stopPropagation();
        openPairingDialog(btn.getAttribute("data-pairing"));
      });
    });
  }

  function updateDlnaBanner() {
    const selected = state.devices.find(function (d) {
      return d.id === state.selectedDeviceId;
    });
    const casting = state.devices.find(function (d) {
      return d.id === state.castingDeviceId || !!d.playback;
    });
    const visible = !!((selected && selected.type === "dlna") || (casting && casting.type === "dlna"));
    els.dlnaBanner.hidden = !visible;
  }

  function renderControls() {
    const status = state.tvStatus;
    const selected = state.devices.find(function (d) {
      return d.id === state.selectedDeviceId;
    });
    const isDlna = !!(selected && selected.type === "dlna");
    const canControl = !!(selected && selected.online && status);
    const tvState = status ? status.state : "idle";
    const preparing = selected ? state.preparingCasts[selected.id] : null;
    const playbackTitle =
      selected && selected.playback && selected.playback.title ? selected.playback.title : "";
    let title = playbackTitle;
    if (!title && selected && selected.id === state.castingDeviceId && state.currentTitle && tvState !== "idle") {
      title = state.currentTitle;
    }
    if (!title && preparing) title = preparing.title;
    if (!title) {
      if (tvState === "playing") {
        title = "电视正在播放";
      } else if (tvState === "paused") {
        title = "电视已暂停";
      } else if (tvState === "buffering") {
        title = "电视缓冲中";
      } else {
        title = "未在播放";
      }
    }
    if (preparing) {
      els.castPreparingHint.hidden = false;
      els.castPreparingHint.textContent = "正在准备「" + preparing.title + "」（处理字幕/音轨可能需要几秒）…";
    } else {
      els.castPreparingHint.hidden = true;
      els.castPreparingHint.textContent = "";
    }
    els.playerTitle.textContent = title;
    els.stateBadge.textContent = tvState;
    els.stateBadge.className = "state-badge " + tvState;
    els.toggleBtn.disabled = !canControl || tvState === "idle";
    els.stopBtn.disabled = !canControl || tvState === "idle";

    if (tvState === "playing") {
      els.toggleBtn.textContent = "暂停";
    } else if (tvState === "paused") {
      els.toggleBtn.textContent = "播放";
    } else {
      els.toggleBtn.textContent = "播放";
    }

    els.volumeBlock.hidden = !isDlna;
    els.dlnaOptions.hidden = !isDlna;
    if (isDlna) {
      const statusVolume = status && typeof status.volume === "number" ? status.volume : null;
      const deviceVolume = typeof selected.volume === "number" ? selected.volume : null;
      const volume = statusVolume !== null ? statusVolume : deviceVolume;
      const volumeAvailable = !!(selected.online && volume !== null);
      els.volumeSlider.disabled = !volumeAvailable;
      if (volumeAvailable) {
        if (!state.draggingVolume) els.volumeSlider.value = String(Math.round(volume));
        els.volumeValue.textContent = Math.round(volume) + "%";
        els.volumeHint.hidden = true;
      } else {
        els.volumeValue.textContent = "—";
        els.volumeHint.hidden = false;
      }
    }

    if (!status) {
      els.seekSlider.value = "0";
      els.positionText.textContent = "00:00";
      els.durationText.textContent = "00:00";
      return;
    }
    const duration = Math.max(0, Number(status.durationMs) || 0);
    const position = Math.max(0, Number(status.positionMs) || 0);
    els.seekSlider.max = String(Math.max(duration, 1));
    if (!state.draggingSeek) {
      els.seekSlider.value = String(Math.min(position, Math.max(duration, 1)));
    }
    els.positionText.textContent = formatTime(state.draggingSeek ? Number(els.seekSlider.value) : position);
    els.durationText.textContent = formatTime(duration);
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = function (n) {
      return n < 10 ? "0" + n : String(n);
    };
    if (hours > 0) return hours + ":" + pad(minutes) + ":" + pad(seconds);
    return pad(minutes) + ":" + pad(seconds);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatSize(bytes) {
    if (!bytes) return "-";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }

  function clearFileSearch() {
    if (state.searchDebounceTimer) {
      clearTimeout(state.searchDebounceTimer);
      state.searchDebounceTimer = null;
    }
    state.searchQuery = "";
    state.searchTruncated = false;
    if (els.fileSearchInput) els.fileSearchInput.value = "";
    if (els.fileSearchClearBtn) els.fileSearchClearBtn.hidden = true;
    if (els.fileSearchHint) {
      els.fileSearchHint.hidden = true;
      els.fileSearchHint.textContent = "";
    }
  }

  function updateFileSearchHint() {
    if (!els.fileSearchHint || !els.fileSearchClearBtn) return;
    els.fileSearchClearBtn.hidden = !state.searchQuery;
    if (!state.searchQuery) {
      els.fileSearchHint.hidden = true;
      els.fileSearchHint.textContent = "";
      return;
    }
    els.fileSearchHint.hidden = false;
    let text = "找到 " + state.filesTotal + " 项匹配";
    if (state.searchTruncated) text += "（已达扫描上限，请输入更精确关键词或进入子目录缩小范围）";
    els.fileSearchHint.textContent = text;
  }

  function fileSearchSubpath(entry) {
    if (!state.searchQuery || !entry || !entry.path) return "";
    let relative = entry.path;
    if (state.currentPath) {
      const prefix = state.currentPath + "/";
      if (!relative.startsWith(prefix)) return "";
      relative = relative.slice(prefix.length);
    }
    const slash = relative.lastIndexOf("/");
    if (slash <= 0) return "";
    return relative.slice(0, slash + 1);
  }

  /** 搜索结果副信息：多根模式下把首段 ~<rootId> 换成根名称，单根模式保持原样。 */
  function formatSearchSubpath(subpath) {
    if (!subpath) return "";
    if (!state.isMultiRoot) return subpath;
    const parts = subpath.replace(/\/+$/, "").split("/");
    parts[0] = formatRootDisplayName(parts[0]);
    return parts.join(" / ");
  }

  function loadFiles(path, append) {
    if (!append) {
      state.currentPath = path || "";
      state.files = [];
      state.filesOffset = 0;
      state.filesTotal = 0;
      // 重新浏览/刷新目录时丢弃字幕/音轨缓存，避免新增或替换媒体文件后仍使用旧列表。
      state.subtitleLists = {};
      state.audioLists = {};
    } else if (state.filesOffset >= state.filesTotal) {
      return;
    }
    const offset = append ? state.filesOffset : 0;
    const reqToken = ++state.filesRequestToken;
    let url = "/api/files?path=" + encodeURIComponent(state.currentPath) + "&limit=200&offset=" + offset;
    if (state.searchQuery) url += "&q=" + encodeURIComponent(state.searchQuery);
    fetch(url, {
      headers: { "x-casthub-token": state.consoleToken },
    })
      .then(function (response) {
        if (reqToken !== state.filesRequestToken) return null;
        if (response.status === 401) {
          showAuthGate("访问令牌无效或已过期，请重新输入。");
          throw new Error("unauthorized");
        }
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (data) {
        if (!data || reqToken !== state.filesRequestToken) return;
        const entries = Array.isArray(data.entries) ? data.entries : [];
        // /api/files 每次都带回根目录元数据，前端据此决定是否按多根展示。
        if (typeof data.isMultiRoot === "boolean") state.isMultiRoot = data.isMultiRoot;
        if (Array.isArray(data.roots)) state.mediaRoots = data.roots;
        state.files = append ? state.files.concat(entries) : entries;
        state.filesOffset = offset + entries.length;
        state.filesTotal = Number(data.total) || state.files.length;
        state.searchTruncated = Boolean(data.truncated);
        renderBreadcrumb();
        renderFiles();
      })
      .catch(function (error) {
        if (reqToken !== state.filesRequestToken) return;
        if (error.message !== "unauthorized") showToast("读取文件列表失败: " + error.message, true);
      });
  }

  /** 把 ~<rootId> 这类虚拟路径首段换成人读的根目录名称；单根模式原样返回。 */
  function formatRootDisplayName(segment) {
    const text = String(segment || "");
    if (!state.isMultiRoot || text.charAt(0) !== "~") return text;
    const rootId = text.slice(1);
    const matched = state.mediaRoots.find(function (root) {
      return root && root.id === rootId;
    });
    return (matched && matched.name) || rootId;
  }

  function renderBreadcrumb() {
    els.breadcrumb.innerHTML = "";
    const root = document.createElement("a");
    root.textContent = "媒体库";
    root.addEventListener("click", function () {
      clearFileSearch();
      loadFiles("");
    });
    els.breadcrumb.appendChild(root);
    if (!state.currentPath) return;
    const parts = state.currentPath.split("/");
    let accumulated = "";
    parts.forEach(function (part) {
      accumulated = accumulated ? accumulated + "/" + part : part;
      const sep = document.createElement("span");
      sep.textContent = "/";
      els.breadcrumb.appendChild(sep);
      const link = document.createElement("a");
      link.textContent = formatRootDisplayName(part);
      const target = accumulated;
      link.addEventListener("click", function () {
        clearFileSearch();
        loadFiles(target);
      });
      els.breadcrumb.appendChild(link);
    });
  }

  function commonVideoNumber(value) {
    return (
      value === 480 ||
      value === 576 ||
      value === 720 ||
      value === 1080 ||
      value === 2160 ||
      value === 4320 ||
      (value >= 1900 && value <= 2099)
    );
  }

  function extractEpisodeLabel(name) {
    const text = String(name || "");
    let match = text.match(/\bS(\d{1,2})[\s._-]*E(\d{1,4})\b/i);
    if (match) {
      return "S" + match[1].padStart(2, "0") + "E" + match[2].padStart(2, "0");
    }
    match = text.match(/(?:^|[^0-9])(\d{1,2})x(\d{1,4})(?![0-9])/i);
    if (match) {
      const season = Number(match[1]);
      const episode = Number(match[2]);
      if (season > 0 && season <= 99 && episode > 0 && episode <= 999) {
        return "S" + String(season).padStart(2, "0") + "E" + String(episode).padStart(2, "0");
      }
    }
    match = text.match(/第\s*(\d{1,4})\s*[集话話回]/);
    if (match) return "第" + String(Number(match[1])) + "集";
    match = text.match(/(?:^|[\s._\[(-])E(?:P)?\.?\s*(\d{1,4})(?=[\s.\]_)]|$)/i);
    if (match && Number(match[1]) <= 999) return "EP" + String(Number(match[1]));
    match = text.match(/(?:^|[\s._])-\s*(\d{1,4})(?:v\d)?(?=[\s._\[(]|$)/i);
    if (match) {
      const episode = Number(match[1]);
      if (episode > 0 && episode <= 999 && !commonVideoNumber(episode)) return "E" + episode;
    }
    match = text.match(/(?:^|[\s._-])(\d{1,4})(?:v\d)?(?=\.[A-Za-z0-9]{2,4}$)/);
    if (match) {
      const episode = Number(match[1]);
      if (episode > 0 && episode <= 999 && !commonVideoNumber(episode)) return "E" + episode;
    }
    const bracket = /[\[\(]\s*(\d{1,4})\s*[\]\)]/g;
    for (;;) {
      match = bracket.exec(text);
      if (!match) break;
      const episode = Number(match[1]);
      if (episode > 0 && episode <= 999 && !commonVideoNumber(episode)) return "E" + episode;
    }
    return "";
  }

  function applyFileNamesMode() {
    els.fileList.classList.toggle("show-full-names", state.showFullFileNames);
    els.toggleFileNamesBtn.textContent = state.showFullFileNames ? "紧凑名称" : "完整名称";
    els.toggleFileNamesBtn.setAttribute("aria-pressed", state.showFullFileNames ? "true" : "false");
  }

  function renderFiles() {
    if (!state.files.length) {
      let emptyText;
      if (state.searchQuery) {
        emptyText = "未找到匹配的文件或文件夹";
      } else if (state.isMultiRoot) {
        emptyText = state.currentPath
          ? "当前目录暂无媒体文件"
          : "暂无可用的媒体目录（请检查 config.json 的 mediaDirs 或 MEDIA_DIRS 后重启中枢）";
      } else {
        emptyText = "此目录为空（把视频放入 MEDIA_DIR 后刷新）";
      }
      els.fileList.innerHTML = '<div class="empty">' + emptyText + "</div>";
      els.loadMoreBtn.hidden = true;
      updateFileSearchHint();
      return;
    }
    els.fileList.innerHTML = "";
    state.files.forEach(function (entry) {
      const row = document.createElement("div");
      row.className = "file-row" + (entry.isDir ? " dir" : "");
      const episode = entry.isDir ? "" : extractEpisodeLabel(entry.name);
      const subpath = formatSearchSubpath(fileSearchSubpath(entry));
      const title = entry.name + (entry.mimeType ? " · " + entry.mimeType : "");
      row.innerHTML =
        '<span class="file-icon">' +
        (entry.isDir ? "📁" : "🎬") +
        "</span>" +
        '<div class="file-main">' +
        (episode ? '<span class="file-episode">' + escapeHtml(episode) + "</span>" : "") +
        '<span class="file-name" title="' +
        escapeHtml(title) +
        '">' +
        escapeHtml(entry.name) +
        "</span>" +
        "</div>" +
        '<span class="file-mime">' +
        escapeHtml(entry.mimeType || (entry.isDir ? "文件夹" : "")) +
        "</span>" +
        '<span class="file-size">' +
        (entry.isDir ? "-" : formatSize(entry.size)) +
        "</span>" +
        '<div class="file-actions"></div>';
      if (subpath) {
        // 多根搜索结果的所属目录含根目录名称，用 DOM 节点写入，避免拼接动态文本。
        const subpathEl = document.createElement("span");
        subpathEl.className = "file-subpath";
        subpathEl.textContent = subpath;
        const main = row.querySelector(".file-main");
        if (main) main.appendChild(subpathEl);
      }
      if (entry.isDir) {
        row.addEventListener("click", function () {
          clearFileSearch();
          loadFiles(entry.path);
        });
      } else {
        const historyEntry = historyForFile(entry);
        const actions = row.querySelector(".file-actions");
        const castBtn = document.createElement("button");
        castBtn.textContent = historyEntry ? "继续播放" : "投屏";
        castBtn.disabled = !state.selectedDeviceId;
        if (historyEntry) castBtn.title = "从上次播放位置继续（" + historyPercent(historyEntry) + "%）";
        castBtn.addEventListener("click", function (event) {
          event.stopPropagation();
          castFile(entry, true);
        });
        actions.appendChild(castBtn);
        if (historyEntry) {
          const restartBtn = document.createElement("button");
          restartBtn.className = "secondary";
          restartBtn.textContent = "从头";
          restartBtn.disabled = !state.selectedDeviceId;
          restartBtn.title = "从头开始播放";
          restartBtn.addEventListener("click", function (event) {
            event.stopPropagation();
            castFile(entry, false);
          });
          actions.appendChild(restartBtn);
        }
        const selectedDevice = state.devices.find(function (d) {
          return d.id === state.selectedDeviceId;
        });
        const queueBtn = document.createElement("button");
        queueBtn.className = "secondary";
        queueBtn.textContent = "加入队列";
        queueBtn.disabled = !selectedDevice;
        queueBtn.title = queueBtn.disabled ? "请先选择设备" : "追加到该设备的播放队列";
        queueBtn.addEventListener("click", function (event) {
          event.stopPropagation();
          if (!state.selectedDeviceId) return;
          openSubtitleDialog(entry, false, "queue");
        });
        actions.appendChild(queueBtn);
      }
      els.fileList.appendChild(row);
    });
    els.loadMoreBtn.hidden = state.filesOffset >= state.filesTotal;
    els.loadMoreBtn.textContent = "加载更多（" + state.filesOffset + "/" + state.filesTotal + "）";
    updateFileSearchHint();
  }

  function applyFileSearch() {
    if (state.searchDebounceTimer) {
      clearTimeout(state.searchDebounceTimer);
      state.searchDebounceTimer = null;
    }
    state.searchQuery = els.fileSearchInput.value.trim();
    els.fileSearchClearBtn.hidden = !state.searchQuery;
    loadFiles(state.currentPath, false);
  }

  els.fileSearchInput.addEventListener("input", function () {
    if (state.searchDebounceTimer) clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = setTimeout(function () {
      state.searchDebounceTimer = null;
      applyFileSearch();
    }, 250);
  });

  els.fileSearchInput.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
      event.preventDefault();
      applyFileSearch();
    } else if (event.key === "Escape" && els.fileSearchInput.value) {
      event.preventDefault();
      clearFileSearch();
      loadFiles(state.currentPath, false);
    }
  });

  els.fileSearchClearBtn.addEventListener("click", function () {
    clearFileSearch();
    loadFiles(state.currentPath, false);
  });

  els.loadMoreBtn.addEventListener("click", function () {
    loadFiles(state.currentPath, true);
  });

  els.toggleFileNamesBtn.addEventListener("click", function () {
    state.showFullFileNames = !state.showFullFileNames;
    applyFileNamesMode();
  });
  applyFileNamesMode();

  els.clearHistoryBtn.addEventListener("click", function () {
    if (!state.history.length) return;
    if (!window.confirm("确定清空全部播放历史？")) return;
    send({ type: "clearHistory" });
  });

  els.queuePlayBtn.addEventListener("click", function () {
    if (!state.selectedDeviceId) return;
    send({ type: "queuePlay", deviceId: state.selectedDeviceId });
  });

  els.queueClearBtn.addEventListener("click", function () {
    if (!state.selectedDeviceId) return;
    if (!window.confirm("确定清空播放队列？正在播放时会先停止当前视频。")) return;
    send({ type: "queueClear", deviceId: state.selectedDeviceId });
  });

  els.addDeviceBtn.addEventListener("click", function () {
    const address = els.deviceAddress.value.trim();
    const token = els.deviceToken.value.trim();
    if (!address) {
      showToast("请输入电视 WS 地址", true);
      return;
    }
    if (!/^\d{6,8}$/.test(token)) {
      showToast("配对码必须是 6-8 位数字", true);
      return;
    }
    if (send({ type: "addDevice", address: address, token: token })) {
      els.deviceAddress.value = "";
      els.deviceToken.value = "";
    }
  });

  els.toggleBtn.addEventListener("click", function () {
    if (!state.tvStatus || !state.selectedDeviceId) return;
    const action = state.tvStatus.state === "playing" ? "pause" : "resume";
    send({ type: "control", deviceId: state.selectedDeviceId, action: action });
  });

  els.stopBtn.addEventListener("click", function () {
    const deviceId = state.selectedDeviceId;
    if (!deviceId) return;
    if (state.castingDeviceId === deviceId) {
      state.castingDeviceId = null;
      state.currentTitle = "";
      updateDlnaBanner();
    }
    clearPreparingCast(deviceId, true);
    renderControls();
    send({ type: "control", deviceId: deviceId, action: "stop" });
  });

  els.refreshDevicesBtn.addEventListener("click", function () {
    if (!send({ type: "refreshDevices" })) return;
    showToast("正在刷新设备并重连离线电视…");
    els.refreshDevicesBtn.disabled = true;
    if (refreshDevicesTimer) clearTimeout(refreshDevicesTimer);
    refreshDevicesTimer = setTimeout(function () {
      refreshDevicesTimer = null;
      els.refreshDevicesBtn.disabled = false;
    }, 10000);
  });

  els.seekSlider.addEventListener("pointerdown", function () {
    state.draggingSeek = true;
  });
  els.seekSlider.addEventListener("input", function () {
    els.positionText.textContent = formatTime(Number(els.seekSlider.value));
  });
  els.seekSlider.addEventListener("change", function () {
    state.draggingSeek = false;
    if (!state.selectedDeviceId) return;
    send({
      type: "control",
      deviceId: state.selectedDeviceId,
      action: "seek",
      positionMs: Number(els.seekSlider.value),
    });
  });

  els.volumeSlider.addEventListener("pointerdown", function () {
    state.draggingVolume = true;
  });
  els.volumeSlider.addEventListener("input", function () {
    els.volumeValue.textContent = els.volumeSlider.value + "%";
  });
  els.volumeSlider.addEventListener("change", function () {
    state.draggingVolume = false;
    sendVolume(Number(els.volumeSlider.value));
  });

  function setUpdateStatus(message) {
    els.updateStatus.textContent = message || "";
  }

  function setInstallButton(label, disabled) {
    els.desktopInstallUpdateBtn.textContent = label;
    els.desktopInstallUpdateBtn.disabled = disabled === true;
  }

  function applyUpdateInfo(info) {
    if (state.desktopUpdateBusy) return;
    const version = info && info.version ? String(info.version) : "";
    els.settingsTabDot.hidden = !version;
    els.desktopInstallUpdateBtn.hidden = !version;
    setInstallButton("立即更新", false);
    if (version) setUpdateStatus("发现新版本 v" + version);
  }

  function applyUpdateProgress(progress) {
    if (!progress || !progress.phase) return;
    if (progress.phase === "downloading") {
      state.desktopUpdateBusy = true;
      els.desktopInstallUpdateBtn.hidden = false;
      setInstallButton(progress.percent > 0 ? "正在下载 " + progress.percent + "%" : "正在下载…", true);
      setUpdateStatus(progress.message || "正在下载更新…");
    } else if (progress.phase === "verifying") {
      state.desktopUpdateBusy = true;
      setInstallButton("正在校验…", true);
      setUpdateStatus("正在校验下载文件…");
    } else if (progress.phase === "installing") {
      state.desktopUpdateBusy = true;
      setInstallButton("正在安装，应用即将重启…", true);
      setUpdateStatus("正在安装，应用即将重启…");
    } else if (progress.phase === "error") {
      state.desktopUpdateBusy = false;
      els.desktopInstallUpdateBtn.hidden = false;
      setInstallButton("重试更新", false);
      setUpdateStatus(progress.message || "更新失败");
    }
  }

  function applyDesktopSettings(settings) {
    if (!settings) return;
    els.autoStartToggle.checked = settings.autoStart === true;
    els.desktopVersion.textContent = settings.version ? "v" + settings.version : "";
    applyUpdateInfo(settings.updateAvailable);
  }

  function setNetworkSettingsStatus(text, isError) {
    els.networkSettingsStatus.textContent = text || "";
    els.networkSettingsStatus.style.color = isError ? "#fca5a5" : "";
  }

  function applyNetworkSettings(settings) {
    if (!settings) return;
    state.networkSettings = settings;
    els.networkSettingsPanel.hidden = false;
    els.networkProxy.value = settings.proxy || "";
    els.networkGithubMirror.value = settings.githubMirror || "";
    els.networkCatalogUrl.value = settings.catalogUrl || "";
    els.networkGithubToken.value = "";
    els.networkGithubToken.placeholder = settings.hasGithubToken
      ? "已配置（留空保持不变，输入新值可替换）"
      : "未配置（可粘贴 Token）";
    els.networkClearGithubToken.checked = false;
    const overrides = settings.overrides || {};
    const labels = [];
    if (overrides.proxy) labels.push("代理");
    if (overrides.githubMirror) labels.push("GitHub 镜像");
    if (overrides.githubToken) labels.push("GitHub Token");
    if (overrides.catalogUrl) labels.push("目录地址");
    els.networkEnvHint.textContent = labels.length ? "环境变量覆盖：" + labels.join("、") : "";
    els.networkSettingsStatus.textContent = settings.hasGithubToken
      ? "GitHub Token 已配置（不会显示明文）"
      : "GitHub Token 未配置";
    els.networkSettingsStatus.style.color = "";
  }

  function requestNetworkSettings() {
    send({ type: "getNetworkSettings" });
  }

  function initDlnaSubtitleMode() {
    try {
      const saved = localStorage.getItem("casthub-subtitle-mode");
      if (saved === "auto" || saved === "server" || saved === "off") {
        els.dlnaSubtitleMode.value = saved;
      }
    } catch (error) {
      /* ignore */
    }
    els.dlnaSubtitleMode.addEventListener("change", function () {
      try {
        localStorage.setItem("casthub-subtitle-mode", els.dlnaSubtitleMode.value);
      } catch (error) {
        /* ignore */
      }
    });
  }

  function initNetworkSettings() {
    els.networkSaveBtn.addEventListener("click", function () {
      if (state.networkSettingsBusy) return;
      state.networkSettingsBusy = true;
      els.networkSaveBtn.disabled = true;
      setNetworkSettingsStatus("正在保存…", false);
      const payload = {
        type: "saveNetworkSettings",
        proxy: els.networkProxy.value.trim(),
        githubMirror: els.networkGithubMirror.value.trim(),
        catalogUrl: els.networkCatalogUrl.value.trim(),
        githubToken: els.networkGithubToken.value,
        clearGithubToken: els.networkClearGithubToken.checked,
      };
      if (!send(payload)) {
        state.networkSettingsBusy = false;
        els.networkSaveBtn.disabled = false;
        setNetworkSettingsStatus("尚未连接中枢", true);
      }
    });
  }

  function setMediaRootsStatus(text, isError) {
    if (!els.mediaRootsStatus) return;
    els.mediaRootsStatus.textContent = text || "";
    els.mediaRootsStatus.style.color = isError ? "#fca5a5" : "";
  }

  function mediaRootRow(name, id, path, badgeText, offline, reason) {
    const row = document.createElement("div");
    row.className = "media-root-row";
    const head = document.createElement("div");
    head.className = "media-root-head";
    const nameEl = document.createElement("span");
    nameEl.className = "media-root-name";
    nameEl.textContent = name || id || "未命名目录";
    head.appendChild(nameEl);
    if (id) {
      const idEl = document.createElement("span");
      idEl.className = "media-root-id";
      idEl.textContent = "~" + id;
      head.appendChild(idEl);
    }
    const badge = document.createElement("span");
    badge.className = "media-root-badge" + (offline ? " offline" : "");
    badge.textContent = badgeText;
    head.appendChild(badge);
    row.appendChild(head);
    if (path) {
      const pathEl = document.createElement("span");
      pathEl.className = "media-root-path";
      pathEl.textContent = path;
      row.appendChild(pathEl);
    }
    if (reason) {
      const reasonEl = document.createElement("span");
      reasonEl.className = "media-root-reason";
      reasonEl.textContent = reason;
      row.appendChild(reasonEl);
    }
    return row;
  }

  function renderMediaRoots(data) {
    if (!els.mediaRootsList) return;
    els.mediaRootsList.textContent = "";
    const roots = data && Array.isArray(data.roots) ? data.roots : [];
    const offlineRoots = data && Array.isArray(data.offlineRoots) ? data.offlineRoots : [];
    roots.forEach(function (root) {
      els.mediaRootsList.appendChild(
        mediaRootRow(root.name, root.id, root.path, "在线", false, ""),
      );
    });
    offlineRoots.forEach(function (root) {
      els.mediaRootsList.appendChild(
        mediaRootRow(root.name, root.id, root.path, "离线", true, root.reason || "目录不可访问"),
      );
    });
    if (!roots.length && !offlineRoots.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "未获取到媒体目录";
      els.mediaRootsList.appendChild(empty);
    }
  }

  function loadMediaRoots(force) {
    if (!els.mediaRootsPanel || !els.mediaRootsList) return;
    if (state.mediaRootsBusy) return;
    if (state.mediaRootsLoaded && !force) return;
    if (!state.consoleToken) return;
    state.mediaRootsBusy = true;
    const token = ++state.mediaRootsRequestToken;
    setMediaRootsStatus("正在读取媒体目录…", false);
    fetch("/api/media-roots", { headers: { "x-casthub-token": state.consoleToken } })
      .then(function (response) {
        if (token !== state.mediaRootsRequestToken) return null;
        if (response.status === 401) {
          showAuthGate("访问令牌无效或已过期，请重新输入。");
          throw new Error("unauthorized");
        }
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (data) {
        if (!data || token !== state.mediaRootsRequestToken) return;
        state.mediaRootsLoaded = true;
        if (typeof data.isMultiRoot === "boolean") state.isMultiRoot = data.isMultiRoot;
        if (Array.isArray(data.roots)) state.mediaRoots = data.roots;
        if (Array.isArray(data.offlineRoots)) state.offlineMediaRoots = data.offlineRoots;
        els.mediaRootsPanel.hidden = false;
        renderMediaRoots(data);
        const onlineCount = Array.isArray(data.roots) ? data.roots.length : 0;
        const offlineCount = Array.isArray(data.offlineRoots) ? data.offlineRoots.length : 0;
        setMediaRootsStatus(
          data.isMultiRoot
            ? "共 " + onlineCount + " 个在线目录" + (offlineCount ? "，" + offlineCount + " 个离线目录" : "")
            : "当前为单目录模式（MEDIA_DIR），配置 mediaDirs 或 MEDIA_DIRS 可启用多目录",
          false,
        );
      })
      .catch(function (error) {
        if (token !== state.mediaRootsRequestToken) return;
        if (error.message === "unauthorized") return;
        els.mediaRootsPanel.hidden = false;
        setMediaRootsStatus("读取媒体目录失败: " + error.message, true);
      })
      .finally(function () {
        if (token !== state.mediaRootsRequestToken) return;
        state.mediaRootsBusy = false;
      });
  }

  function initMediaRoots() {
    if (!els.mediaRootsRefreshBtn) return;
    els.mediaRootsRefreshBtn.addEventListener("click", function () {
      loadMediaRoots(true);
    });
  }

  function initDesktopSettings() {
    const desktop = window.casthubDesktop;
    if (!desktop) return;
    els.desktopSettingsPanel.hidden = false;
    desktop
      .getSettings()
      .then(applyDesktopSettings)
      .catch(function () {
        showToast("读取桌面设置失败", true);
      });
    // 托盘菜单也能改开机自启；窗口重新获得焦点时从 config.json 刷新开关，保证双向同步。
    window.addEventListener("focus", function () {
      desktop
        .getSettings()
        .then(applyDesktopSettings)
        .catch(function () {
          /* ignore */
        });
    });
    els.autoStartToggle.addEventListener("change", function () {
      const target = els.autoStartToggle.checked;
      els.autoStartToggle.disabled = true;
      desktop
        .setAutoStart(target)
        .then(function (result) {
          els.autoStartToggle.checked = !!(result && result.autoStart);
          if (!result || !result.ok) {
            showToast("设置开机自启失败: " + (result && result.error ? result.error : "未知错误"), true);
            return;
          }
          showToast(result.autoStart ? "已开启开机自启" : "已关闭开机自启");
        })
        .catch(function (error) {
          els.autoStartToggle.checked = !target;
          showToast("设置开机自启失败: " + error.message, true);
        })
        .finally(function () {
          els.autoStartToggle.disabled = false;
        });
    });
    els.desktopCheckUpdatesBtn.addEventListener("click", function () {
      els.desktopCheckUpdatesBtn.disabled = true;
      setUpdateStatus("正在检查…");
      desktop
        .checkUpdates()
        .then(function (result) {
          if (result && result.status === "found") {
            applyUpdateInfo({ version: result.version || String(result.latest || "").replace(/^v/i, "") });
          } else if (result && result.status === "latest") {
            applyUpdateInfo(null);
            setUpdateStatus("已是最新版本");
          } else if (result && result.status === "skipped") {
            applyUpdateInfo(null);
            setUpdateStatus("未配置更新仓库");
          } else {
            applyUpdateInfo(null);
            setUpdateStatus("检查失败: " + (result && result.message ? result.message : "未知错误"));
          }
        })
        .catch(function (error) {
          setUpdateStatus("检查失败: " + error.message);
        })
        .finally(function () {
          els.desktopCheckUpdatesBtn.disabled = false;
        });
    });
    els.desktopInstallUpdateBtn.addEventListener("click", function () {
      if (state.desktopUpdateBusy) return;
      state.desktopUpdateBusy = true;
      els.desktopInstallUpdateBtn.hidden = false;
      setInstallButton("正在准备…", true);
      setUpdateStatus("正在准备更新…");
      desktop
        .installUpdate()
        .then(function (result) {
          if (result && result.ok) return;
          state.desktopUpdateBusy = false;
          els.desktopInstallUpdateBtn.hidden = false;
          setInstallButton("重试更新", false);
          const message = result && result.error ? result.error : "未知错误";
          setUpdateStatus("更新失败: " + message);
          showToast("更新失败: " + message, true);
        })
        .catch(function (error) {
          state.desktopUpdateBusy = false;
          els.desktopInstallUpdateBtn.hidden = false;
          setInstallButton("重试更新", false);
          setUpdateStatus("更新失败: " + error.message);
          showToast("更新失败: " + error.message, true);
        });
    });
    desktop.onUpdateAvailable(function (info) {
      if (info && info.version) {
        applyUpdateInfo(info);
        showToast("发现新版本 v" + info.version + "，可在桌面设置或托盘菜单立即更新");
      }
    });
    if (typeof desktop.onUpdateProgress === "function") {
      desktop.onUpdateProgress(applyUpdateProgress);
    }
  }

  function setTvDesktopStatus(text, isError) {
    els.tvDesktopStatus.textContent = text || "";
    els.tvDesktopStatus.className = "tv-desktop-status" + (text ? (isError ? " bad" : " ok") : "");
  }

  function setTvDesktopProgress(percent) {
    const value = percent === null || percent === undefined ? null : Math.max(0, Math.min(100, Number(percent) || 0));
    if (value === null) {
      els.tvDesktopProgress.hidden = true;
      els.tvDesktopProgress.firstElementChild.style.width = "0%";
      return;
    }
    els.tvDesktopProgress.hidden = false;
    els.tvDesktopProgress.firstElementChild.style.width = value + "%";
  }

  function formatBytes(value) {
    const size = Number(value) || 0;
    if (size <= 0) return "未知大小";
    if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + " MB";
    if (size >= 1024) return Math.round(size / 1024) + " KB";
    return size + " B";
  }

  function selectedTvDesktopApp() {
    const info = state.tvDesktop;
    if (!info || !Array.isArray(info.apps)) return null;
    const selected = state.tvDesktopAppId || info.activeAppId || null;
    return info.apps.find(function (app) {
      return app.id === selected;
    }) || null;
  }

  function tvDesktopAppName() {
    const app = selectedTvDesktopApp();
    return (app && app.name) || (state.tvDesktop && state.tvDesktop.appName) || "Aerial";
  }

  function tvDesktopInstallLabel(busy) {
    if (busy) return "正在执行…";
    const app = selectedTvDesktopApp();
    const info = state.tvDesktop;
    const kind = (app && app.installKind) || (info && info.installKind) || "launcher";
    return kind === "launcher" ? "一键安装桌面" : "安装 " + tvDesktopAppName();
  }

  function setTvDesktopBusy(busy) {
    state.tvDesktopBusy = !!busy;
    els.tvDesktopInstallBtn.disabled = !!busy;
    if (els.tvDesktopMultiscreenBtn) els.tvDesktopMultiscreenBtn.disabled = !!busy;
    els.tvDesktopUninstallBtn.disabled = !!busy || !state.tvDesktop || !state.tvDesktop.adb || !state.tvDesktop.adb.available;
    els.tvDesktopRefreshBtn.disabled = !!busy;
    els.tvDesktopInstallBtn.textContent = tvDesktopInstallLabel(!!busy);
  }

  function selectedTvDesktopDeviceId() {
    const id = els.tvDesktopDevice.value;
    return id ? id : null;
  }

  /** 拉取面板信息；带 deviceId 时中枢会顺带查电视上已装的 Aerial 版本。 */
  function requestTvDesktopInfo(force) {
    const deviceId = selectedTvDesktopDeviceId();
    const payload = { type: "getDesktopInfo" };
    if (deviceId) payload.deviceId = deviceId;
    if (state.tvDesktopAppId) payload.appId = state.tvDesktopAppId;
    if (state.tvDesktopVariantId) payload.variantId = state.tvDesktopVariantId;
    if (force) payload.force = true;
    send(payload);
  }

  function queryTvDesktopInstalled(deviceId) {
    if (!deviceId || state.tvDesktopBusy) return;
    if (state.tvDesktopInstalled[deviceId]) return;
    state.tvDesktopInstalledPending = deviceId;
    const payload = { type: "getDesktopInfo", deviceId: deviceId };
    if (state.tvDesktopAppId) payload.appId = state.tvDesktopAppId;
    if (state.tvDesktopVariantId) payload.variantId = state.tvDesktopVariantId;
    send(payload);
  }

  function applyTvDesktopInfo(msg) {
    // 应用/变体切换会并发发多个 getDesktopInfo，响应可能乱序返回。
    // 丢弃与当前选择不一致的旧响应，否则面板信息会和下拉框错位（例如选中 TVBox 却显示红果的版本）。
    if (state.tvDesktopAppId && msg.activeAppId && msg.activeAppId !== state.tvDesktopAppId) return;
    // 选了「自动匹配」时中枢回的是匹配结果，不能拿它覆盖用户的选择，否则下拉会跳回具体变体。
    if (
      state.tvDesktopVariantId &&
      state.tvDesktopVariantId !== "auto" &&
      msg.variantId &&
      msg.variantId !== state.tvDesktopVariantId
    ) {
      return;
    }
    state.tvDesktop = msg;
    if (msg.activeAppId) state.tvDesktopAppId = msg.activeAppId;
    const installed = msg.installed;
    if (installed && installed.deviceId) {
      state.tvDesktopInstalled[installed.deviceId] = installed;
      if (state.tvDesktopInstalledPending === installed.deviceId) state.tvDesktopInstalledPending = null;
    }
    renderTvDesktop();
    // 首次连上后自动查一次当前选中电视的已装版本（之后切设备按需查、结果缓存）。
    if (!installed && !state.tvDesktopAutoQueried && !state.tvDesktopBusy) {
      const deviceId = selectedTvDesktopDeviceId();
      if (deviceId) {
        state.tvDesktopAutoQueried = true;
        queryTvDesktopInstalled(deviceId);
      }
    }
  }

  /** 「刷新」：绕过中枢 10 分钟发布缓存，并重新读取已装版本。 */
  function refreshTvDesktop() {
    const deviceId = selectedTvDesktopDeviceId();
    state.tvDesktopAutoQueried = true;
    if (deviceId) {
      delete state.tvDesktopInstalled[deviceId];
      state.tvDesktopInstalledPending = deviceId;
    }
    requestTvDesktopInfo(true);
  }

  function renderTvDesktopGuide(guide, tip) {
    const tipBox = els.tvDesktopBrandTip;
    const box = els.tvDesktopGuide;
    if (!tipBox || !box) return;
    tipBox.textContent = "";
    tipBox.hidden = !tip;
    if (tip) tipBox.textContent = tip;
    box.innerHTML = "";
    box.hidden = !guide;
    const multiBtn = els.tvDesktopMultiscreenBtn;
    if (multiBtn) {
      const fallback = guide && guide.fallback && guide.fallback.method === "multiscreen" ? guide.fallback : null;
      multiBtn.hidden = !fallback;
      multiBtn.textContent = fallback ? fallback.label : "没有 U 盘？用多屏互动推送";
      multiBtn.title = fallback && fallback.description ? fallback.description : "";
    }
    if (!guide) return;
    const title = document.createElement("h3");
    title.textContent = guide.title || "安装指引";
    box.appendChild(title);
    if (guide.summary) {
      const summary = document.createElement("p");
      summary.textContent = guide.summary;
      box.appendChild(summary);
    }
    if (Array.isArray(guide.steps) && guide.steps.length) {
      const list = document.createElement("ol");
      guide.steps.forEach(function (step) {
        const item = document.createElement("li");
        item.textContent = step;
        list.appendChild(item);
      });
      box.appendChild(list);
    }
    if (Array.isArray(guide.notes) && guide.notes.length) {
      const notes = document.createElement("ul");
      notes.className = "notes";
      guide.notes.forEach(function (note) {
        const item = document.createElement("li");
        item.textContent = note;
        notes.appendChild(item);
      });
      box.appendChild(notes);
    }
  }

  function renderTvCatalogHint(catalog) {
    if (!els.tvDesktopCatalogHint) return;
    if (!catalog || typeof catalog !== "object") {
      els.tvDesktopCatalogHint.textContent = "";
      els.tvDesktopCatalogHint.hidden = true;
      return;
    }
    const parts = [];
    if (catalog.mode === "custom") {
      const host = typeof catalog.host === "string" ? catalog.host : "";
      parts.push("目录来源：自定义" + (host ? "（" + host + "）" : ""));
      const added = Number(catalog.addedCount);
      if (Number.isFinite(added) && added > 0) parts.push("已加载 " + added + " 个外部应用");
    } else {
      parts.push("目录来源：默认内置目录");
    }
    const warnings = Array.isArray(catalog.warnings) ? catalog.warnings : [];
    if (warnings.length > 0) parts.push(warnings.length + " 条目录告警（已忽略非法项）");
    els.tvDesktopCatalogHint.textContent = parts.join(" · ");
    els.tvDesktopCatalogHint.hidden = false;
  }

  function renderTvDesktop() {
    const info = state.tvDesktop;
    if (!info) {
      els.tvDesktopLoading.hidden = false;
      els.tvDesktopPanel.hidden = true;
      return;
    }
    els.tvDesktopLoading.hidden = true;
    els.tvDesktopPanel.hidden = false;

    const apps = Array.isArray(info.apps) ? info.apps : [];
    renderTvCatalogHint(info.catalog);
    let appName = info.appName || "Aerial";
    let installKind = info.installKind || "launcher";
    let selectionPending = false;
    if (apps.length) {
      const previousApp = els.tvDesktopApp.value || state.tvDesktopAppId || info.activeAppId || apps[0].id;
      els.tvDesktopApp.innerHTML = "";
      apps.forEach(function (app) {
        const option = document.createElement("option");
        option.value = app.id;
        option.textContent = app.source === "catalog" ? app.name + "（自定义目录）" : app.name;
        els.tvDesktopApp.appendChild(option);
      });
      const keepApp = apps.some(function (app) {
        return app.id === previousApp;
      });
      els.tvDesktopApp.value = keepApp ? previousApp : apps[0].id;
      const active = apps.find(function (app) {
        return app.id === els.tvDesktopApp.value;
      }) || apps[0];
      appName = active.name || appName;
      installKind = active.installKind || installKind;
      selectionPending =
        (!!info.activeAppId && active.id !== info.activeAppId) ||
        (!!state.tvDesktopVariantId &&
          state.tvDesktopVariantId !== "auto" &&
          !!info.variantId &&
          state.tvDesktopVariantId !== info.variantId);
      const variants = Array.isArray(active.variants) ? active.variants : [];
      const manualVariant = state.tvDesktopVariantId && state.tvDesktopVariantId !== "auto";
      const previousVariant = els.tvDesktopVariant.value || (manualVariant ? state.tvDesktopVariantId : "auto");
      els.tvDesktopVariant.innerHTML = "";
      if (variants.length > 1) {
        const autoOption = document.createElement("option");
        autoOption.value = "auto";
        autoOption.textContent = "自动匹配（按电视系统属性）";
        els.tvDesktopVariant.appendChild(autoOption);
      }
      variants.forEach(function (variant) {
        const option = document.createElement("option");
        option.value = variant.id;
        option.textContent = variant.name + (variant.id === active.defaultVariant ? "（推荐）" : "");
        els.tvDesktopVariant.appendChild(option);
      });
      const keepVariant =
        (previousVariant === "auto" && variants.length > 1) ||
        variants.some(function (variant) {
          return variant.id === previousVariant;
        });
      els.tvDesktopVariant.value = keepVariant
        ? previousVariant
        : variants.length > 1
          ? "auto"
          : active.defaultVariant;
      els.tvDesktopVariantRow.hidden = variants.length <= 1;
      els.tvDesktopIntro.textContent =
        active.description +
        (active.installKind === "launcher"
          ? " 需要先在电视上开启 ADB 调试，安装后会接管 Home 键。"
          : " 需要先在电视上开启 ADB 调试，安装后可在电视应用列表里打开。") +
        (active.sharedPackage
          ? " 注意：这些变体共用同一个包名（" + variants.map(function (variant) { return variant.packageName; })[0] + "），同一台电视只能装一个，换版本请先卸载；直接重新安装会自动卸掉旧包。"
          : "");
      if (active.notice) {
        els.tvDesktopAppNotice.textContent = active.notice;
        els.tvDesktopAppNotice.hidden = false;
      } else {
        els.tvDesktopAppNotice.textContent = "";
        els.tvDesktopAppNotice.hidden = true;
      }
      if (els.tvDesktopFooterHint) {
        els.tvDesktopFooterHint.textContent =
          active.id === "casthub"
            ? "安装包随 CastHub Releases 发布，由本机从 GitHub 下载并强制校验 SHA-256。adb 缺失时可点下方按钮查看下载地址。电视端不接管桌面，装完在应用列表里打开即可。"
            : active.installKind === "launcher"
              ? "安装包不随 CastHub 分发，安装时从 GitHub 官方发布页（或官网镜像）下载；提供 SHA-256 时强制校验，未提供时会在开始前要求确认来源可信。adb 缺失时可点下方按钮查看下载地址。还原只做通用步骤，品牌定制项请用官方脚本。"
              : "安装包不随 CastHub 分发，安装时从 GitHub 官方发布页下载；提供 SHA-256 时强制校验，未提供时会在开始前要求确认来源可信。adb 缺失时可点下方按钮查看下载地址。普通应用只做卸载，不涉及桌面还原。";
      }
    }

    const adb = info.adb || {};
    const adbOk = !!adb.available;
    els.tvDesktopAdbStatus.textContent = adbOk ? "adb 就绪" + (adb.version ? " " + adb.version : "") : "adb 未找到";
    els.tvDesktopAdbStatus.className = "tv-desktop-head-status " + (adbOk ? "ok" : "bad");

    const targets = Array.isArray(info.targets) ? info.targets : [];
    const previous = els.tvDesktopDevice.value;
    els.tvDesktopDevice.innerHTML = "";
    if (!targets.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "暂无可用设备（先在上方添加电视）";
      els.tvDesktopDevice.appendChild(option);
    } else {
      targets.forEach(function (target) {
        const option = document.createElement("option");
        option.value = target.deviceId;
        option.textContent = (target.name || target.deviceId) + (target.ip ? " · " + target.ip : " · 无法解析 IP");
        els.tvDesktopDevice.appendChild(option);
      });
      const keep = targets.some(function (target) {
        return target.deviceId === previous;
      });
      els.tvDesktopDevice.value = keep ? previous : targets[0].deviceId;
    }

    const meta = els.tvDesktopMeta;
    meta.innerHTML = "";
    function addLine(label, value, className) {
      const line = document.createElement("div");
      const code = document.createElement("code");
      if (className) code.className = className;
      code.textContent = value;
      line.textContent = label + "：";
      line.appendChild(code);
      meta.appendChild(line);
    }
    if (!adbOk) {
      addLine("adb", adb.hint || "未找到 adb，请安装 platform-tools 或把 adb 加入 PATH");
    } else {
      addLine("adb", adb.path || "");
    }
    const profile = info.deviceProfile;
    if (profile) {
      const parts = [];
      if (profile.brand) parts.push(profile.brand);
      if (profile.model) parts.push(profile.model);
      if (profile.manufacturer) parts.push(profile.manufacturer);
      if (profile.sdkInt !== null && profile.sdkInt !== undefined) parts.push("Android API " + profile.sdkInt);
      if (Array.isArray(profile.abis) && profile.abis.length) parts.push(profile.abis.join("/"));
      if (parts.length) addLine("电视系统", parts.join(" · "));
    }
    if (info.variantSource && info.variantSource !== "manual") {
      addLine("匹配方式", info.variantReason || "按系统属性自动匹配");
    }
    if (selectionPending) {
      addLine(appName, "正在读取最新版本信息…");
    } else if (info.release) {
      const release = info.release;
      addLine(
        appName,
        "v" +
          String(release.tag || "").replace(/^v/i, "") +
          " · " +
          formatBytes(release.sizeBytes) +
          (release.channel === "github" ? "" : " · " + (release.channel === "mirror" ? "官网镜像" : "自定义")),
      );
      addLine("sha256", release.sha256 || "发布页未提供校验和");
    } else {
      addLine(appName, info.releaseError || "无法获取最新版本信息");
    }

    const deviceId = selectedTvDesktopDeviceId();
    const installed = deviceId ? state.tvDesktopInstalled[deviceId] : null;
    if (deviceId && !selectionPending) {
      if (state.tvDesktopInstalledPending === deviceId) {
        addLine("电视上的 " + appName, "正在读取…");
      } else if (installed && installed.error) {
        addLine("电视上的 " + appName, installed.error);
      } else if (installed && !installed.installed) {
        addLine("电视上的 " + appName, "未安装");
      } else if (installed) {
        addLine("电视上的 " + appName, "v" + String(installed.version || ""));
        if (installed.updateAvailable && info.release) {
          addLine(
            "可更新",
            "有新版本 v" + String(info.release.tag || "").replace(/^v/i, "") + "，可重新一键安装升级",
            "update",
          );
        }
      }
    }

    // 切换应用/变体后旧响应里的 installGuide 仍可能挂在 state 上，等待新信息期间不要展示旧指南。
    const guide = selectionPending ? null : info.installGuide || state.tvDesktopResultGuide;
    const brandTip = selectionPending ? null : info.brandTip || state.tvDesktopResultTip;
    renderTvDesktopGuide(guide, brandTip);
    setTvDesktopBusy(state.tvDesktopBusy);
    if (selectionPending) {
      els.tvDesktopInstallBtn.disabled = true;
      els.tvDesktopUninstallBtn.disabled = true;
    } else if (deviceId && !installed && state.tvDesktopInstalledPending !== deviceId) {
      queryTvDesktopInstalled(deviceId);
    }
    els.tvDesktopInstallBtn.textContent = state.tvDesktopBusy
      ? "正在执行…"
      : guide && guide.method === "usb"
        ? "请按上方 U 盘步骤安装"
        : installKind === "launcher"
          ? "一键安装桌面"
          : "安装 " + appName;
    if (guide && guide.method === "usb" && !state.tvDesktopBusy) els.tvDesktopInstallBtn.disabled = true;
    els.tvDesktopUninstallBtn.textContent = installKind === "launcher" ? "还原原桌面" : "卸载 " + appName;
    els.tvDesktopLauncherRestoreWrap.hidden = installKind !== "launcher";
  }

  function renderTvDesktopStep(step) {
    const row = document.createElement("div");
    row.className = "tv-desktop-step";
    const mark = document.createElement("span");
    mark.className = step.ok ? "ok" : step.required ? "fail" : "skip";
    mark.textContent = step.ok ? "✓" : step.required ? "✗" : "–";
    const body = document.createElement("div");
    const cmd = document.createElement("div");
    cmd.className = "cmd";
    cmd.textContent = step.command;
    body.appendChild(cmd);
    if (step.output) {
      const out = document.createElement("div");
      out.className = "out";
      out.textContent = step.output;
      body.appendChild(out);
    }
    row.appendChild(mark);
    row.appendChild(body);
    return row;
  }

  function renderTvDesktopResult(result) {
    renderTvDesktopGuide(result.installGuide, result.brandTip);
    const steps = Array.isArray(result.steps) ? result.steps : [];
    els.tvDesktopSteps.innerHTML = "";
    steps.forEach(function (step) {
      els.tvDesktopSteps.appendChild(renderTvDesktopStep(step));
    });
    els.tvDesktopStepsWrap.hidden = steps.length === 0;
    if (steps.length) els.tvDesktopStepsWrap.open = !result.ok;
    setTvDesktopProgress(null);
    setTvDesktopStatus(result.message || (result.ok ? "已完成" : "执行失败"), !result.ok);
    showToast(result.message || (result.ok ? "已完成" : "执行失败"), !result.ok);
  }

  function applyTvDesktopProgress(progress) {
    if (!progress) return;
    state.tvDesktopBusy = true;
    setTvDesktopBusy(true);
    const percent = Number(progress.percent);
    if (isFinite(percent) && percent > 0) {
      setTvDesktopProgress(percent);
      setTvDesktopStatus(progress.action === "uninstall" ? "正在还原…" : "正在下载安装包 " + percent + "%", false);
    } else {
      setTvDesktopStatus(progress.action === "uninstall" ? "正在还原…" : "正在准备…", false);
    }
  }

  function selectedTvDesktopTarget() {
    const info = state.tvDesktop;
    if (!info || !Array.isArray(info.targets)) return null;
    const id = els.tvDesktopDevice.value;
    return (
      info.targets.find(function (target) {
        return target.deviceId === id;
      }) || null
    );
  }

  function copyText(text, okMessage) {
    if (!text) return;
    const fallback = function () {
      showToast(text, false);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast(okMessage, false);
      }, fallback);
      return;
    }
    fallback();
  }

  function startTvDesktopInstall(installMethod) {
      if (state.tvDesktopBusy) return;
      const target = selectedTvDesktopTarget();
      if (!target) {
        showToast("请先选择目标电视", true);
        return;
      }
      if (!target.ip) {
        showToast("无法从设备地址解析电视 IP", true);
        return;
      }
      if (!state.tvDesktop || !state.tvDesktop.adb || !state.tvDesktop.adb.available) {
        setTvDesktopStatus(state.tvDesktop && state.tvDesktop.adb ? state.tvDesktop.adb.hint : "adb 不可用", true);
        return;
      }
      const info = state.tvDesktop || {};
      const selectedApp = selectedTvDesktopApp();
      const appName = (selectedApp && selectedApp.name) || info.appName || "Aerial";
      const isLauncher = ((selectedApp && selectedApp.installKind) || info.installKind || "launcher") === "launcher";
      const variantName = info.variantName ? "（" + info.variantName + "）" : "";
      if (
        !window.confirm(
          installMethod === "multiscreen"
            ? "即将通过 TCL 多屏互动把 " + appName + variantName + " 推送到「" + (target.name || target.ip) + "」安装。电视上会弹窗，请用遥控器选择「同意」。确定继续？"
            : isLauncher
              ? "即将在「" + (target.name || target.ip) + "」上安装 " + appName + " 并接管 Home 键，确定继续？"
              : "即将在「" + (target.name || target.ip) + "」上安装 " + appName + variantName + "，确定继续？",
        )
      ) {
        return;
      }
      const payload = { type: "installDesktop", deviceId: target.deviceId };
      if (installMethod === "multiscreen") payload.installMethod = "multiscreen";
      if (selectedApp) payload.appId = selectedApp.id;
      else if (info.activeAppId) payload.appId = info.activeAppId;
      // 自动匹配时把 "auto" 传给中枢，让它在真正安装前按当时的系统属性再确认一次变体。
      if (state.tvDesktopVariantId === "auto") payload.variantId = "auto";
      else if (state.tvDesktopVariantId) payload.variantId = state.tvDesktopVariantId;
      else if (info.variantId) payload.variantId = info.variantId;
      const customUrl = els.tvDesktopCustomUrl.value.trim();
      if (customUrl) payload.apkUrl = customUrl;
      const release = state.tvDesktop && state.tvDesktop.release;
      if (customUrl || (release && !release.sha256)) {
        if (
          !window.confirm(
            "当前 " + appName + " 安装包未提供 SHA-256 校验值，无法验证下载完整性。请确认下载来源可信，是否继续？",
          )
        ) {
          return;
        }
        payload.allowUnverified = true;
      }
      state.tvDesktopResultGuide = null;
      state.tvDesktopResultTip = null;
      els.tvDesktopStepsWrap.hidden = true;
      setTvDesktopBusy(true);
      setTvDesktopStatus("正在准备…", false);
      setTvDesktopProgress(0);
      if (!send(payload)) {
        setTvDesktopBusy(false);
        setTvDesktopProgress(null);
      }
    }

  function initTvDesktop() {
    els.tvDesktopInstallBtn.addEventListener("click", function () {
      startTvDesktopInstall("adb");
    });
    els.tvDesktopMultiscreenBtn.addEventListener("click", function () {
      startTvDesktopInstall("multiscreen");
    });

    els.tvDesktopUninstallBtn.addEventListener("click", function () {
      if (state.tvDesktopBusy) return;
      const target = selectedTvDesktopTarget();
      if (!target) {
        showToast("请先选择目标电视", true);
        return;
      }
      const info = state.tvDesktop || {};
      const selectedApp = selectedTvDesktopApp();
      const appName = (selectedApp && selectedApp.name) || info.appName || "Aerial";
      const isLauncher = ((selectedApp && selectedApp.installKind) || info.installKind || "launcher") === "launcher";
      if (
        !window.confirm(
          isLauncher
            ? "将卸载 " + appName + " 并尝试恢复原厂桌面，确定继续？"
            : "将卸载 " + appName + "，确定继续？",
        )
      ) {
        return;
      }
      els.tvDesktopStepsWrap.hidden = true;
      setTvDesktopBusy(true);
      setTvDesktopStatus(isLauncher ? "正在还原…" : "正在卸载…", false);
      setTvDesktopProgress(0);
      const uninstallPayload = { type: "uninstallDesktop", deviceId: target.deviceId };
      if (selectedApp) uninstallPayload.appId = selectedApp.id;
      else if (info.activeAppId) uninstallPayload.appId = info.activeAppId;
      // 卸载必须针对具体变体（包名），不能用 auto。
      if (state.tvDesktopVariantId && state.tvDesktopVariantId !== "auto") {
        uninstallPayload.variantId = state.tvDesktopVariantId;
      } else if (info.variantId) uninstallPayload.variantId = info.variantId;
      if (!send(uninstallPayload)) {
        setTvDesktopBusy(false);
        setTvDesktopProgress(null);
      }
    });

    els.tvDesktopRefreshBtn.addEventListener("click", function () {
      refreshTvDesktop();
    });

    els.tvDesktopDevice.addEventListener("change", function () {
      state.tvDesktopResultGuide = null;
      state.tvDesktopResultTip = null;
      renderTvDesktop();
    });

    // 切换应用/变体：已装版本要重新查（同一台电视上装的是另一个包）。
    els.tvDesktopApp.addEventListener("change", function () {
      state.tvDesktopAppId = els.tvDesktopApp.value || null;
      state.tvDesktopVariantId = null;
      state.tvDesktopResultGuide = null;
      state.tvDesktopResultTip = null;
      // 换应用后变体下拉要回到「自动匹配」，否则会沿用上一个应用选中的变体 id。
      els.tvDesktopVariant.value = "";
      state.tvDesktopInstalled = {};
      state.tvDesktopInstalledPending = null;
      state.tvDesktopAutoQueried = true;
      renderTvDesktop();
      requestTvDesktopInfo(false);
    });

    els.tvDesktopVariant.addEventListener("change", function () {
      state.tvDesktopVariantId = els.tvDesktopVariant.value || null;
      state.tvDesktopResultGuide = null;
      state.tvDesktopResultTip = null;
      state.tvDesktopInstalled = {};
      state.tvDesktopInstalledPending = null;
      state.tvDesktopAutoQueried = true;
      renderTvDesktop();
      requestTvDesktopInfo(false);
    });

    els.tvDesktopPlatformToolsBtn.addEventListener("click", function () {
      const info = state.tvDesktop;
      if (!info || !info.platformToolsUrl) {
        showToast("暂无下载地址", true);
        return;
      }
      copyText(info.platformToolsUrl, "已复制 platform-tools 下载地址");
    });

    els.tvDesktopCopyRestoreBtn.addEventListener("click", function () {
      const command =
        "curl -fsSL https://aerial.qust.me/install.sh | bash -s restore --uninstall";
      copyText(command, "已复制官方还原命令（macOS/Linux 终端执行）");
    });
  }

  function initTabs() {
    els.tabBtnCast.addEventListener("click", function () {
      switchTab("cast");
    });
    els.tabBtnTvAssistant.addEventListener("click", function () {
      switchTab("tv-assistant");
    });
    els.tabBtnSettings.addEventListener("click", function () {
      switchTab("settings");
    });
  }

  els.connectBtn.addEventListener("click", function () {
    const token = els.consoleTokenInput.value.trim();
    if (token.length < 16) {
      els.authError.textContent = "访问令牌至少 16 个字符，请查看 console-token.txt。";
      return;
    }
    state.consoleToken = token;
    try {
      localStorage.setItem("casthub-token", token);
    } catch (error) {
      /* ignore */
    }
    els.authError.textContent = "";
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
      state.ws = null;
    }
    state.mediaRootsLoaded = false;
    loadFiles("");
    loadMediaRoots(false);
    connectWs();
  });

  function start() {
    if (!state.consoleToken) {
      showAuthGate("");
      return;
    }
    hideAuthGate();
    loadFiles("");
    loadMediaRoots(false);
    connectWs();
  }

  start();
  initTabs();
  initDesktopSettings();
  initTvDesktop();
  initDlnaSubtitleMode();
  initNetworkSettings();
  initMediaRoots();
})();
