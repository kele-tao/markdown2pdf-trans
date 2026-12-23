/* 转换控制模块：启动 / 轮询 / 暂停继续取消 / 结果渲染 / 失败重试 */
(function () {
  "use strict";

  const api = window.M2PApi;
  const ui = window.M2PUI;
  const $ = (id) => document.getElementById(id);
  const ws = () => window.M2PWorkspace;

  const runtime = { polling: null };

  const FINAL_STATES = ["SUCCESS", "FAILURE", "STOPPED"];

  function fmtElapsed(ms) {
    if (!ms || ms < 0) return "0 s";
    return ui.duration(ms);
  }

  function describeState(data) {
    const counts = data.counts || {};
    const total = counts.total || ws().state.files.length || 0;
    const done = counts.done || 0;
    const elapsed = fmtElapsed(data.elapsed_ms || 0);
    switch (data.state) {
      case "PREPARING":
        return "准备中 · 已用时 " + elapsed;
      case "RUNNING":
        return "正在处理 " + done + " / " + total + " 个文件 · 已用时 " + elapsed;
      case "PAUSED":
        return "已暂停 · 已用时 " + elapsed;
      case "STOPPING":
        return "正在取消 · 已用时 " + elapsed;
      case "SUCCESS":
        return "已完成 · " + total + " 个文件 · 用时 " + elapsed;
      case "FAILURE":
        return "部分失败 · 成功 " + (counts.success || 0) + " / 失败 " + (counts.failed || 0) + " · 用时 " + elapsed;
      case "STOPPED":
        return "已停止 · 已完成 " + done + " / " + total + " 个文件 · 用时 " + elapsed;
      default:
        return "等待开始";
    }
  }

/* ------------------------------------------------------------ 转换 */
  async function start() {
    if (!ws().state.taskId) return;
    const button = $("start-btn");
    button.disabled = true;
    try {
      await api.start(ws().state.taskId, ws().collectOptions());
      $("card-progress").hidden = false;
      $("card-files").hidden = true;
      $("result-summary").hidden = true;
      $("download-btn").hidden = true;
      $("progress-sub").textContent = "准备中…";
      ws().state.lastLogCount = 0;
      ui.clear($("log-box"));
      setStep(3);
      startPolling();
      ui.toast({ kind: "info", title: "已开始转换", desc: "可在右侧查看进度与日志" });
    } catch (err) {
      ui.toast({ kind: "error", title: "无法启动转换", desc: err.message });
    } finally {
      button.disabled = false;
    }
  }

  async function controlImpl(action) {
    if (!ws().state.taskId) return;
    try {
      await api[action](ws().state.taskId);
      poll();
    } catch (err) {
      ui.toast({ kind: "error", title: "操作失败", desc: err.message });
    }
  }

  async function poll() {
    if (!ws().state.taskId) return;
    let data;
    try {
      data = await api.status(ws().state.taskId);
    } catch (err) {
      stopPolling();
      ui.toast({ kind: "error", title: "无法获取任务状态", desc: err.message });
      return;
    }
    applyStatus(data);
    if (["SUCCESS", "FAILURE", "STOPPED"].includes(data.state)) {
      stopPolling();
      finish(data);
    }
  }

  function applyStatus(data) {
    const pct = Math.max(0, Math.min(100, data.progress || 0));
    $("progress-pct").textContent = pct + "%";
    $("progress-bar").style.width = pct + "%";
    $("progress-role").setAttribute("aria-valuenow", String(pct));
    $("stat-total").textContent = (data.counts && data.counts.total) || ws().state.files.length;
    $("stat-success").textContent = (data.counts && data.counts.success) || 0;
    $("stat-failed").textContent = (data.counts && data.counts.failed) || 0;
    // 在状态更新前先记录耗时，供结果摘要复用
    runtime.lastElapsed = data.elapsed_ms || 0;
    $("progress-current").textContent = data.current_file || "";
    $("progress-sub").textContent = describeState(data);
    const badge = $("state-badge");
    badge.textContent = ui.STATE_LABEL[data.state] || data.state;
    badge.className = "badge badge-" + (ui.STATE_TONE[data.state] || "info") + " badge-dot";
    const bar = $("progress-bar");
    bar.classList.toggle("is-paused", data.state === "PAUSED");
    bar.classList.toggle("is-failed", data.state === "FAILURE");
    const active = ["RUNNING", "PAUSED", "PREPARING", "STOPPING"].includes(data.state);
    $("pause-btn").hidden = data.state !== "RUNNING";
    $("resume-btn").hidden = data.state !== "PAUSED";
    $("cancel-btn").hidden = !active;

    const box = $("log-box");
    (data.logs || []).forEach((entry) => {
      const line = document.createElement("div");
      line.className = "log-line";
      line.dataset.level = entry.level || "info";
      const ts = document.createElement("span");
      ts.className = "log-ts";
      const date = new Date((entry.ts || 0) * 1000);
      ts.textContent = String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0") + ":" + String(date.getSeconds()).padStart(2, "0");
      const message = document.createElement("span");
      message.className = "log-msg";
      message.textContent = entry.message || "";
      line.appendChild(ts);
      line.appendChild(message);
      box.appendChild(line);
    });
    if (data.logs && data.logs.length) box.scrollTop = box.scrollHeight;

    if (data.files && data.files.length) renderResults(data.files, data);
  }

  function renderResults(files, meta) {
    $("card-files").hidden = false;
    const container = $("result-files");
    ui.clear(container);
    const failed = files.filter((item) => item.state === "failed");
    $("files-sub").textContent = failed.length ? failed.length + " 个文件失败，可单独重试" : "全部文件已处理";
    renderSummary(files, meta || {});
    files.forEach((file) => {
      const row = document.createElement("div");
      row.className = "result-file";
      const name = ui.el("span", "file-name", file.path);
      const tone = file.state === "success" ? "success" : file.state === "failed" ? "danger" : "info";
      const label = { success: "成功", failed: "失败", running: "处理中", pending: "等待", skipped: "跳过" }[file.state] || file.state;
      row.appendChild(ui.badge(label, tone));
      row.appendChild(name);
      if (file.translated_name) row.appendChild(ui.el("span", "file-meta", file.translated_name));
      const pages = file.pages || {};
      const pageText = [pages.original ? "原 " + pages.original : "", pages.translated ? "译 " + pages.translated : "", pages.bilingual ? "双 " + pages.bilingual : ""].filter(Boolean).join(" · ");
      if (pageText) row.appendChild(ui.el("span", "file-meta", pageText));
      if (file.error) {
        const err = ui.el("span", "file-meta", file.error);
        err.style.color = "var(--danger)";
        err.title = file.error;
        err.style.maxWidth = "260px";
        err.style.overflow = "hidden";
        err.style.textOverflow = "ellipsis";
        row.appendChild(err);
      }
      if (file.state === "failed") {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn btn-sm";
        retry.textContent = "重试";
        retry.addEventListener("click", () => retryFile(file.path));
        row.appendChild(retry);
      }
      container.appendChild(row);
    });
  }

  function renderSummary(files, meta) {
    const box = $("result-summary");
    const state = meta.state || "";
    if (!FINAL_STATES.includes(state)) {
      box.hidden = true;
      return;
    }
    const success = files.filter((item) => item.state === "success").length;
    const failed = files.filter((item) => item.state === "failed").length;
    const skipped = files.filter((item) => item.state === "skipped").length;
    box.hidden = false;
    ui.clear(box);
    box.dataset.state = state;

    const stats = ui.el("div", "result-stats");
    const addStat = (value, label, tone) => {
      const item = ui.el("div", "result-stat");
      const strong = ui.el("strong", "", String(value));
      if (tone) strong.style.color = "var(--" + tone + ")";
      item.appendChild(strong);
      item.appendChild(ui.el("span", "", label));
      stats.appendChild(item);
    };
    addStat(success, "成功", "success");
    addStat(failed, "失败", failed ? "danger" : "");
    if (skipped) addStat(skipped, "跳过", "");
    addStat(ui.duration(meta.elapsed_ms || runtime.lastElapsed || 0), "总耗时", "");
    box.appendChild(stats);

    const actions = ui.el("div", "result-actions");
    if (failed) {
      const retryAll = document.createElement("button");
      retryAll.type = "button";
      retryAll.className = "btn btn-sm";
      retryAll.textContent = "重试全部失败";
      retryAll.addEventListener("click", () => retryAllFailed());
      actions.appendChild(retryAll);
    }
    if (actions.childNodes.length) box.appendChild(actions);
  }

  async function retryAllFailed() {
    try {
      await api.retry(ws().state.taskId);
      ui.toast({ kind: "info", title: "已提交重试", desc: "正在重新处理失败文件" });
      $("result-summary").hidden = true;
      startPolling();
    } catch (err) {
      ui.toast({ kind: "error", title: "重试失败", desc: err.message });
    }
  }

  async function retryFile(path) {
    try {
      await api.retry(ws().state.taskId, path);
      ui.toast({ kind: "info", title: "已提交重试", desc: path });
      startPolling();
    } catch (err) {
      ui.toast({ kind: "error", title: "重试失败", desc: err.message });
    }
  }

  function finish(data) {
    setStep(3);
    const canDownload = Boolean(data.result_url);
    $("download-btn").hidden = !canDownload;
    if (data.state === "SUCCESS") {
      ui.toast({ kind: "success", title: "转换完成", desc: "可下载结果 ZIP" });
    } else if (data.state === "FAILURE") {
      ui.toast({ kind: "error", title: "部分文件失败", desc: data.error || "请查看文件明细并重试失败项" });
    } else {
      ui.toast({ kind: "warning", title: "任务已停止", desc: canDownload ? "已完成的部分仍可下载" : "未生成可下载的产物" });
    }
    ws().refreshPreview(true);
  }

  function setStep(step) {
    document.querySelectorAll(".step").forEach((node) => {
      const value = Number(node.dataset.step);
      node.dataset.state = value < step ? "done" : value === step ? "active" : "pending";
    });
  }

  function reset() {
    stopPolling();
    ws().state.taskId = null;
    ws().state.files = [];
    ws().state.selectedFile = "";
    ws().state.glossary = [];
    ws().state.theme = "default";
    $("card-config").hidden = true;
    $("card-progress").hidden = true;
    $("card-files").hidden = true;
    $("file-list").hidden = true;
    $("upload-summary").hidden = true;
    $("download-btn").hidden = true;
    $("progress-sub").textContent = "准备中…";
    $("progress-pct").textContent = "0%";
    $("progress-bar").style.width = "0%";
    ui.clear($("log-box"));
    ws().renderGlossary();
    if (window.M2PPreview) window.M2PPreview.reset();
    setStep(1);
    ws().renderThemes();
  }

  function startPolling() {
    stopPolling();
    runtime.polling = setInterval(poll, 900);
  }

  function stopPolling() {
    if (runtime.polling) clearInterval(runtime.polling);
    runtime.polling = null;
  }

  async function copyLog() {
    const box = $("log-box");
    const text = (box ? box.innerText : "").trim();
    if (!text) {
      ui.toast({ kind: "info", title: "暂无日志可复制" });
      return;
    }
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (err) {
      // 非安全上下文（http 非 localhost）下 clipboard API 不可用，回退到临时 textarea
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      copied = document.execCommand("copy");
      area.remove();
    }
    ui.toast({ kind: copied ? "success" : "warning", title: copied ? "日志已复制" : "复制失败", desc: copied ? text.split("\n").length + " 行" : "请手动选中日志文本复制" });
  }

  function init() {
    $("log-copy").addEventListener("click", copyLog);
    // 配置阶段快捷键：Ctrl/Cmd + Enter 直接开始转换
    document.addEventListener("keydown", (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.key !== "Enter") return;
      const config = $("card-config");
      if (config && !config.hidden && ws().state.taskId) {
        event.preventDefault();
        start();
      }
    });
  }

  window.M2PConversion = {
    init,
    start,
    control: controlImpl,
    poll,
    startPolling,
    stopPolling,
    reset,
    renderResults,
    setStep,
  };
})();