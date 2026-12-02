import {
  SEARCH_RADIUS, amapPointLink, deviceFamily, distanceLabel, mapChoices,
  relativeMetres, wgsPoint, withinRadius,
} from "./geo.mjs";

const $ = id => document.getElementById(id);
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const httpsUrl = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
};
const device = deviceFamily(navigator);
const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const hourMinute = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
// Typical approximate-mode fixes can be much larger than the length of one block.
const ACCURACY_LIMIT = 300;
const NAV_STATUS = {
  idle: "授权定位，或先选一个参考点。",
  pending: "正在获取手机位置…",
  denied: "定位未获授权。可在浏览器设置允许，或选择参考点。",
  unavailable: "暂时无法取得位置。可重新定位，或选择参考点。",
  unsupported: "当前页面无法定位。请用 Safari 打开 HTTPS 地址，或选择参考点。",
  timeout: "定位超时。可重新定位，或选择参考点。",
  stopped: "实时定位已停止。可重新定位，或选择参考点。",
  reference: "直线距离按所选参考点计算。",
};

async function launch() {
  const payload = await fetch("./venues.json", { cache: "no-cache" });
  if (!payload.ok) throw new Error("venues.json could not be loaded");
  const { venues: rows, days, references: anchors, pending } = await payload.json();
  const venues = rows.map(venue => ({ ...venue, wgs: wgsPoint(venue.point) }));
  const byId = new Map(venues.map(venue => [venue.id, venue]));
  const references = anchors.map(anchor => ({ ...anchor, wgs: wgsPoint(anchor.point) })).filter(anchor => anchor.wgs);
  const select = $("reference");
  const locate = $("locate");
  const stop = $("stop");
  const map = $("map-plot");
  const results = $("results");
  const sheet = $("nav-sheet");

  let origin = null;
  let phase = "idle";
  let coarseAccuracy = null;
  let activeTag = "";
  let wantsLocation = false;
  let touchedLocation = false;
  let watchId = null;
  let generation = 0;
  let waitTimer;
  let activeTrigger = null;
  let visibleResults = [];
  let renderedIds = "";
  const cards = new Map();

  function stateText() {
    if (phase === "coarse") {
      const precision = distanceLabel(coarseAccuracy).join(" ");
      return `本次误差约 ${precision}。可开启精确位置，或选择参考点。`;
    }
    if (phase === "live") return `精度约 ${Math.ceil(origin.accuracy)} 米 · ${clock.format(origin.timestamp)} 更新`;
    return NAV_STATUS[phase] ?? NAV_STATUS.idle;
  }

  function renderStatus() {
    const title = origin?.kind === "reference" ? `${origin.name} · 手动参考`
      : origin?.kind === "live" ? (phase === "live" ? "我的位置 · 实时" : "上次定位")
      : phase === "pending" ? "正在定位" : phase === "idle" ? "等待定位" : "定位未完成";
    const detail = origin?.kind === "live" && phase !== "live"
      ? `${stateText()} 上次更新 ${clock.format(origin.timestamp)}。` : stateText();
    if ($("location-title").textContent !== title) $("location-title").textContent = title;
    if ($("location-detail").textContent !== detail) $("location-detail").textContent = detail;
    $("location-title").dataset.state = phase;
    locate.textContent = wantsLocation || (phase !== "idle" && phase !== "reference") ? "重新定位" : "定位找店";
    stop.hidden = !wantsLocation;
  }

  function clearLocationWatch() {
    generation++;
    clearTimeout(waitTimer);
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }

  function startLocation() {
    clearLocationWatch();
    if (!window.isSecureContext || !navigator.geolocation) {
      wantsLocation = false;
      phase = "unsupported";
      renderNearby();
      return;
    }
    wantsLocation = true;
    phase = "pending";
    renderNearby();
    const current = generation;
    waitTimer = setTimeout(() => {
      if (current === generation && phase === "pending") {
        phase = "timeout";
        renderNearby();
      }
    }, 14000);
    try {
      watchId = navigator.geolocation.watchPosition(fix => {
        if (current !== generation) return;
        clearTimeout(waitTimer);
        const { latitude, longitude, accuracy } = fix.coords;
        const point = wgsPoint({ lat: latitude, lon: longitude, crs: "WGS84" });
        if (!point || !Number.isFinite(accuracy) || accuracy < 0) {
          phase = "unavailable";
        } else if (accuracy > ACCURACY_LIMIT) {
          coarseAccuracy = accuracy;
          phase = "coarse";
        } else {
          phase = "live";
          origin = {
            kind: "live", name: "我的位置", wgs: point, accuracy,
            timestamp: Number.isFinite(fix.timestamp) ? fix.timestamp : Date.now(),
          };
          select.value = "";
        }
        renderNearby();
      }, error => {
        if (current !== generation) return;
        clearTimeout(waitTimer);
        phase = ({ 1: "denied", 2: "unavailable", 3: "timeout" })[error.code] ?? "unavailable";
        if (error.code === 1) {
          wantsLocation = false;
          clearLocationWatch();
        }
        renderNearby();
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 12000 });
    } catch {
      clearLocationWatch();
      wantsLocation = false;
      phase = "unavailable";
      renderNearby();
    }
  }

  function selectReference() {
    touchedLocation = true;
    wantsLocation = false;
    clearLocationWatch();
    const selected = references.find(item => item.id === select.value);
    origin = selected ? { ...selected, kind: "reference" } : null;
    phase = selected ? "reference" : "idle";
    renderNearby();
  }

  function plannedStatus(venue) {
    if (!venue.postedHours?.length) return "";
    const now = hourMinute.format(Date.now());
    const withinHours = venue.postedHours.some(([from, to]) =>
      from <= to ? from <= now && now < to : now >= from || now < to);
    return withinHours ? "按公示时段预计营业" : "当前不在公示时段";
  }

  function card(venue, showDistance = false) {
    const tagClass = { 必吃: "must", 顺路: "along", 备选: "alternative" }[venue.tag] ?? "alternative";
    const infoLinks = (venue.sources ?? []).map(({ label, url }) => {
      const safe = httpsUrl(url);
      return safe ? `<a href="${escape(safe)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>` : "";
    }).join("");
    const poiLink = amapPointLink(venue);
    const image = venue.photo && httpsUrl(venue.photo.source) && /^\.\/photos\/[\w.-]+$/i.test(venue.photo.file)
      ? `<figure><img src="${escape(venue.photo.file)}" alt="${escape(venue.name)} ${escape(venue.photo.kind)}" loading="lazy" decoding="async">
          <figcaption><a href="${escape(venue.photo.source)}" target="_blank" rel="noopener noreferrer">${escape(venue.photo.kind)} · ${escape(venue.photo.credit)}</a></figcaption>
        </figure>` : "";
    const element = document.createElement("article");
    element.className = "venue-card";
    element.dataset.venue = venue.id;
    element.tabIndex = -1;
    element.innerHTML = `
      <div class="card-head">
        ${showDistance ? '<span class="venue-index" aria-hidden="true"></span>' : ""}
        <div class="card-title">
          <div class="card-meta"><span class="tag ${tagClass}">${escape(venue.tag)}</span>${venue.pointKind !== "门店" ? '<span class="point-tag">景区／馆区参照</span>' : ""}</div>
          <h3>${escape(venue.name)}</h3>
        </div>
        ${showDistance ? '<div class="distance"><strong></strong><span></span></div>' : ""}
      </div>
      <p class="address">${icon("pin")}<span>${escape(venue.address)}</span></p>
      <div class="menu-line"><span class="food">${escape(venue.dishes)}</span><span class="price">${escape(venue.price)}</span></div>
      <div class="order-line"><p><strong>两人点法</strong> ${escape(venue.order)}</p>
        ${venue.wgs ? `<button type="button" class="button go" data-nav="${escape(venue.id)}">${venue.pointKind === "门店" ? "去这里" : "到参照点"}</button>` : ""}
      </div>
      <details class="venue-details">
        <summary>营业与来源<span class="hours-status">${escape(plannedStatus(venue))}</span>${icon("chevron")}</summary>
        <div class="venue-info">
          <p><strong>营业参考</strong> ${escape(venue.hours)}</p>
          ${venue.phone ? `<p><strong>电话</strong> <a href="tel:${escape(venue.phone.replace(/[^0-9+]/g, ""))}">${escape(venue.phone)}</a></p>` : ""}
          ${venue.note ? `<p>${escape(venue.note)}</p>` : ""}
          ${venue.pointNote ? `<p>${escape(venue.pointNote)}</p>` : ""}
          ${venue.quality ? `<p class="point-quality">${escape(venue.quality)}</p>` : ""}
          ${image}
          <p class="verified">核验记录 · ${escape(venue.checked)}</p>
          <div class="source-links">${poiLink ? `<a href="${escape(poiLink)}" target="_blank" rel="noopener noreferrer">高德定位点</a>` : ""}${infoLinks}</div>
        </div>
      </details>`;
    return element;
  }

  function drawMap() {
    if ($("nearby").hidden || !map.clientWidth || !map.clientHeight) return;
    const width = map.clientWidth;
    const height = map.clientHeight;
    const x = width / 2;
    const y = height / 2;
    const radius = Math.min(width, height) / 2 - 18;
    const scale = radius / SEARCH_RADIUS;
    const centerLabel = $("map-center-label");
    const pins = $("map-pins");
    const focusedPin = document.activeElement?.dataset?.pin;
    const fragment = document.createDocumentFragment();
    const reserved = [{x, y}, {x: width - 22, y: 22}];
    const rays = [];
    const rings = [1000, 3000, 5000].map(km =>
      `<circle class="ring" cx="${x}" cy="${y}" r="${km * scale}"/>`).join("");

    // Keep tight clusters legible. The short leader always ends at the true point.
    for (const [index, { venue, metres }] of visibleResults.entries()) {
      const delta = relativeMetres(origin.wgs, venue.wgs);
      const raw = { x: x + delta.x * scale, y: y + delta.y * scale };
      const offset = [
        [0, 0],
        ...[34, 60, 86, 112].flatMap(step => Array.from({length: 12}, (_, i) => {
          const angle = (i * Math.PI) / 6;
          return [Math.cos(angle) * step, Math.sin(angle) * step];
        })),
      ];
      const position = offset.map(([dx, dy]) => ({ x: raw.x + dx, y: raw.y + dy })).find(p =>
        17 <= p.x && p.x <= width - 17 && 17 <= p.y && p.y <= height - 17
        && (Math.abs(p.x - x) > 64 || p.y < y - 3 || p.y > y + 51)
        && reserved.every(mark => Math.hypot(mark.x - p.x, mark.y - p.y) >= 31)) ?? raw;
      reserved.push(position);
      if (Math.hypot(position.x - raw.x, position.y - raw.y) > 4) {
        rays.push(`<path class="leader" d="M${raw.x} ${raw.y} L${position.x} ${position.y}"/><circle class="pin-dot" cx="${raw.x}" cy="${raw.y}" r="2.2"/>`);
      }
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "map-pin";
      marker.dataset.pin = venue.id;
      marker.style.left = `${position.x}px`;
      marker.style.top = `${position.y}px`;
      marker.setAttribute("aria-label", `${index + 1}号 ${venue.name}，${distanceLabel(metres).join(" ")}`);
      marker.title = venue.name;
      marker.textContent = String(index + 1);
      fragment.append(marker);
    }
    $("map-drawing").setAttribute("viewBox", `0 0 ${width} ${height}`);
    $("map-drawing").innerHTML = `${rings}${rays.join("")}${origin ? `<circle class="center-halo" cx="${x}" cy="${y}" r="11"/><circle class="center-dot" cx="${x}" cy="${y}" r="5"/>` : ""}`;
    pins.replaceChildren(fragment);
    if (focusedPin) [...pins.children].find(pin => pin.dataset.pin === focusedPin)?.focus({ preventScroll: true });
    centerLabel.hidden = !origin;
    centerLabel.textContent = origin?.kind === "live" && phase !== "live" ? "上次定位" : origin?.name ?? "";
    centerLabel.title = origin?.kind === "live"
      ? `WGS84 · ${origin.wgs.lat.toFixed(5)}, ${origin.wgs.lon.toFixed(5)}` : origin?.pointLabel ?? "";
    $("map-caption-state").textContent = origin ? (origin.kind === "reference" ? "以地标为参照" : phase === "live" ? "以我的位置为中心" : "以上次位置为中心") : "待选择定位方式";
  }

  function renderNearby() {
    renderStatus();
    const centreText = origin?.kind === "reference" ? `距所选地点 · ${origin.name}`
      : origin?.kind === "live" ? (phase === "live" ? "距我的位置" : "距上次定位") : "";
    $("distance-basis").textContent = centreText ? `${centreText} · 直线距离` : "直线距离 · 由近到远";
    visibleResults = withinRadius(venues, origin?.wgs, activeTag);
    $("result-count").hidden = !origin;
    $("result-count").textContent = `${visibleResults.length} 家`;
    $("empty").hidden = visibleResults.length > 0;
    $("clear-filter").hidden = !origin || !activeTag;
    if (!visibleResults.length) {
      $("empty-title").textContent = origin ? "没有符合条件的门店" : "先选定位方式";
      $("empty-copy").textContent = origin
        ? (activeTag ? "可清除筛选，查看附近所有推荐。" : "5 公里内暂时没有收录的门店，可以查看四日攻略。")
        : "选好位置，就能看到 5 公里内的攻略门店。";
    }
    const nextCards = visibleResults.map(({ venue, metres }, index) => {
      if (!cards.has(venue.id)) cards.set(venue.id, card(venue, true));
      const element = cards.get(venue.id);
      const [number, unit] = distanceLabel(metres);
      element.querySelector(".venue-index").textContent = index + 1;
      const numberNode = element.querySelector(".distance strong");
      numberNode.textContent = number;
      const unitNode = element.querySelector(".distance span");
      unitNode.textContent = unit;
      element.querySelector(".distance").setAttribute("aria-label", `${centreText} ${number} ${unit}`);
      element.querySelector(".hours-status").textContent = plannedStatus(venue);
      return element;
    });
    const nextIds = nextCards.map(element => element.dataset.venue).join(",");
    if (renderedIds !== nextIds) {
      const focused = results.contains(document.activeElement) ? document.activeElement : null;
      results.replaceChildren(...nextCards);
      if (focused && results.contains(focused)) focused.focus({ preventScroll: true });
      renderedIds = nextIds;
    }
    drawMap();
  }

  function setFilter(value) {
    activeTag = value;
    $("filters").querySelectorAll("button").forEach(button => {
      button.setAttribute("aria-pressed", button.dataset.tag === value ? "true" : "false");
    });
    renderNearby();
  }

  function fillGuide() {
    for (const day of days) {
      const nav = document.createElement("a");
      nav.href = `#day-${day.day}`;
      nav.textContent = `DAY ${day.day}`;
      $("day-nav").append(nav);
      const section = document.createElement("section");
      section.id = `day-${day.day}`;
      section.className = "day-section";
      section.innerHTML = `<header class="day-title">
        <p class="day-kicker">DAY ${escape(day.day)}</p>
        <div><h2>${escape(day.title)}</h2><span>${escape(day.budget)}</span></div>
        <p>${escape(day.route)}</p>
        <p class="day-note">${escape(day.note)}</p>
      </header>`;
      const rows = document.createElement("div");
      rows.className = "guide-cards";
      rows.append(...venues.filter(venue => venue.day === day.day).map(venue => card(venue)));
      section.append(rows);
      $("guide-days").append(section);
    }
    const excluded = [...venues.filter(venue => venue.pointNote).map(venue => ({
      name: venue.name, note: venue.pointNote,
    })), ...pending];
    $("pending-items").innerHTML = excluded.map(item =>
      `<p><strong>${escape(item.name)}</strong> ${escape(item.note)}</p>`).join("");
  }

  function syncView() {
    const hash = location.hash;
    const day = /^#day-[1-4]$/.test(hash);
    const guide = day || hash === "#guide";
    $("guide").hidden = !guide;
    $("nearby").hidden = guide;
    document.querySelectorAll(".top-nav a").forEach(link => {
      if ((link.hash === "#guide") === guide) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    if (day) requestAnimationFrame(() => $(hash.slice(1)).scrollIntoView({ block: "start" }));
    else if (hash) window.scrollTo(0, 0);
    if (!guide) renderNearby();
  }

  function openMapSheet(venue, trigger) {
    if (!venue?.wgs) return;
    activeTrigger = trigger;
    $("nav-destination").textContent = venue.name;
    $("nav-address").textContent = venue.pointKind === "门店"
      ? venue.address : `${venue.pointKind}定位点 · ${venue.address}`;
    $("map-choices").innerHTML = mapChoices(venue, device).map(item =>
      `<a class="map-option" href="${escape(item.url)}" rel="noreferrer">
        <span class="map-option-icon">${icon(item.icon)}</span><span><strong>${escape(item.name)}</strong><small>${escape(item.description)}</small></span>
      </a>`).join("");
    sheet.showModal();
    document.body.classList.add("sheet-open");
  }

  references.forEach(item => select.add(new Option(item.name, item.id)));
  select.disabled = false;
  locate.disabled = false;
  select.addEventListener("change", selectReference);
  locate.addEventListener("click", () => {
    touchedLocation = true;
    startLocation();
  });
  stop.addEventListener("click", () => {
    touchedLocation = true;
    wantsLocation = false;
    clearLocationWatch();
    phase = "stopped";
    if (origin?.kind === "live") origin = null;
    renderNearby();
    locate.focus();
  });
  $("filters").addEventListener("click", event => {
    const button = event.target.closest("button[data-tag]");
    if (button) setFilter(button.dataset.tag);
  });
  $("clear-filter").addEventListener("click", () => {
    setFilter("");
    $("filters").querySelector('button[data-tag=""]').focus();
  });
  $("map-pins").addEventListener("click", event => {
    const venue = cards.get(event.target.closest("[data-pin]")?.dataset.pin);
    if (venue) {
      venue.scrollIntoView({ block: "start" });
      venue.focus({ preventScroll: true });
    }
  });
  document.querySelector("main").addEventListener("click", event => {
    const button = event.target.closest("button[data-nav]");
    if (button) openMapSheet(byId.get(button.dataset.nav), button);
  });
  sheet.addEventListener("click", event => {
    if (event.target.closest("a.map-option")) {
      setTimeout(() => sheet.close(), 0);
      return;
    }
    if (event.target !== sheet) return;
    const bounds = sheet.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right
        || event.clientY < bounds.top || event.clientY > bounds.bottom) sheet.close();
  });
  sheet.addEventListener("close", () => {
    document.body.classList.remove("sheet-open");
    activeTrigger?.focus({ preventScroll: true });
  });
  window.addEventListener("hashchange", syncView);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearLocationWatch();
    else if (wantsLocation && watchId === null) startLocation();
  });
  window.addEventListener("pagehide", clearLocationWatch);
  window.addEventListener("pageshow", event => {
    if (event.persisted && wantsLocation && watchId === null && !document.hidden) startLocation();
  });
  new ResizeObserver(drawMap).observe(map);
  fillGuide();
  syncView();
  if (window.isSecureContext && navigator.geolocation && navigator.permissions?.query) {
    try {
      const permission = await navigator.permissions.query({ name: "geolocation" });
      if (permission.state === "granted" && !touchedLocation && !document.hidden) startLocation();
    } catch {
      // The locate button remains available when the browser can't query permission state.
    }
  }
}

launch().catch(error => {
  console.error(error);
  $("load-error").hidden = false;
  $("load-error").textContent = "门店数据暂时加载失败，请刷新页面。";
  $("nearby").hidden = true;
  $("guide").hidden = true;
});
