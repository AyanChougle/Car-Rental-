/**
 * js/admin-service-records.js
 * Admin-Only Vehicle Service Tagging, Invoice Photo Upload & DB Sync Module.
 * Strictly accessible only to verified Admin / Super-Admin accounts.
 */

import { api } from "./Kruzly-api.js?v=20261001-v2";
import { isAdminUser } from "./auth.js?v=20261207-v1";
import {
  openImageLightbox,
  isAllowedMediaFile,
  isPdfDocument,
  createDocPreviewSvg,
} from "./image-lightbox.js?v=20261112-v3";

const $ = (id) => document.getElementById(id);

const SERVICE_PAGE_SIZE = 10;

let serviceRecordsData = [];
let serviceSummaryStats = {
  total_records: 0,
  total_amount: 0,
  month_amount: 0,
  unique_vehicles: 0,
};
let serviceVehicleSummary = {};
let editingServiceId = null;
let editingExistingInvoice = null;
let pendingClearInvoice = false;
let pendingPreviewBlobUrl = null;
let currentPage = 1;
let serviceInitialized = false;

let getVehiclesFn = () => [];
let getUserFn = () => null;
let getHubIdFn = () => "";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatINR(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "₹0";
  return `₹${Math.round(num).toLocaleString("en-IN")}`;
}

function formatKm(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0 km";
  return `${Math.round(num).toLocaleString("en-IN")} km`;
}

function normalizeReg(regNo = "") {
  return String(regNo || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function todayYmd() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDisplayDate(ymd = "") {
  const raw = String(ymd || "").trim();
  if (!raw) return "—";
  const parts = raw.slice(0, 10).split("-");
  if (parts.length !== 3) return raw;
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function revokePendingPreview() {
  if (pendingPreviewBlobUrl) {
    try {
      URL.revokeObjectURL(pendingPreviewBlobUrl);
    } catch (_) {}
    pendingPreviewBlobUrl = null;
  }
}

function setStatusMessage(msg, isError = false, isSuccess = false) {
  const el = $("serviceFormStatus");
  if (!el) return;
  el.textContent = msg || "";
  el.style.color = isError ? "#ef476f" : isSuccess ? "#06d6a0" : "var(--kr-cyan, #4fd7ff)";
}

function updateInvoicePreviewUI({ file = null, existing = null } = {}) {
  const wrap = $("serviceInvoicePreviewWrap");
  const thumbBox = $("serviceInvoiceThumbBox");
  const nameEl = $("serviceInvoicePreviewName");
  const subEl = $("serviceInvoicePreviewSub");
  const labelEl = $("serviceInvoiceFileLabel");

  revokePendingPreview();

  if (file) {
    if (wrap) wrap.hidden = false;
    if (nameEl) nameEl.textContent = file.name;
    const kb = Math.max(1, Math.round(file.size / 1024));
    if (subEl) subEl.textContent = `${kb.toLocaleString("en-IN")} KB · Ready to upload`;
    if (labelEl) labelEl.textContent = file.name;

    if (thumbBox) {
      if (isPdfDocument(file.name, file.type)) {
        const svgUrl = createDocPreviewSvg("PDF", file.name);
        thumbBox.innerHTML = `<img src="${escapeHtml(svgUrl)}" alt="PDF Invoice" />`;
      } else if (file.type.startsWith("image/")) {
        pendingPreviewBlobUrl = URL.createObjectURL(file);
        thumbBox.innerHTML = `<img src="${escapeHtml(pendingPreviewBlobUrl)}" alt="Invoice Preview" />`;
      } else {
        const svgUrl = createDocPreviewSvg("DOC", file.name);
        thumbBox.innerHTML = `<img src="${escapeHtml(svgUrl)}" alt="Invoice File" />`;
      }
    }
    return;
  }

  if (existing && (existing.invoiceUrl || existing.invoiceMediaId)) {
    if (wrap) wrap.hidden = false;
    const dispName = existing.invoiceName || existing.invoiceMediaId || "Saved Invoice";
    if (nameEl) nameEl.textContent = dispName;
    if (subEl) subEl.textContent = "Currently stored in vault";
    if (labelEl) labelEl.textContent = "Upload new file to replace saved invoice";
    if (thumbBox) {
      const iconLabel = isPdfDocument(dispName) ? "PDF" : "IMG";
      const svgUrl = createDocPreviewSvg(iconLabel, "Saved");
      thumbBox.innerHTML = `<img src="${escapeHtml(svgUrl)}" alt="Saved Invoice" />`;
    }
    return;
  }

  if (wrap) wrap.hidden = true;
  if (thumbBox) thumbBox.innerHTML = "";
  if (labelEl) labelEl.textContent = "Choose invoice photo or PDF receipt";
}

function updateVehicleHistoryHint(regNo = "") {
  const hintEl = $("serviceVehicleHistoryHint");
  if (!hintEl) return;

  const norm = normalizeReg(regNo);
  if (!norm) {
    hintEl.hidden = true;
    hintEl.textContent = "";
    return;
  }

  const info =
    serviceVehicleSummary[norm] ||
    Object.values(serviceVehicleSummary).find((v) => normalizeReg(v.regNo) === norm) ||
    null;

  if (!info) {
    hintEl.hidden = false;
    hintEl.innerHTML = `New vehicle tag: no prior service history recorded for <strong>${escapeHtml(regNo.toUpperCase())}</strong>.`;
    return;
  }

  hintEl.hidden = false;
  hintEl.innerHTML = `Last service: <strong>${formatKm(info.odometerKm)}</strong> on <strong>${formatDisplayDate(info.serviceDate)}</strong> · ${info.serviceCount} tag(s) · Total spent: <strong>${formatINR(info.totalSpent)}</strong>`;
}

export function populateServiceVehicleDropdowns(vehiclesList = null) {
  let vehicles = Array.isArray(vehiclesList) && vehiclesList.length ? vehiclesList : getVehiclesFn();
  if ((!vehicles || vehicles.length === 0) && typeof window !== "undefined" && Array.isArray(window.fleetVehicles)) {
    vehicles = window.fleetVehicles;
  }
  const quickSelect = $("serviceVehicleSelect");
  const filterSelect = $("serviceFilterRegSelect");

  // Deduplicate vehicles by normalized regNo
  const seen = new Set();
  const options = [];
  (vehicles || []).forEach((v) => {
    const reg = String(v.regNo || v.reg_no || "").trim().toUpperCase();
    if (!reg || reg === "TBD") return;
    const key = normalizeReg(reg);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const carName = `${v.brand || ""} ${v.model || ""}`.trim() || v.carName || reg;
    options.push({
      regNo: reg,
      carName,
      carId: v.carId || v.car_id || "",
      vehicleId: v.id || null,
      hubId: v.hubId || v.hub_id || "",
    });
  });

  // Also include vehicles present in existing service records even if removed from active catalog
  serviceRecordsData.forEach((rec) => {
    const reg = String(rec.regNo || "").trim().toUpperCase();
    const key = normalizeReg(reg);
    if (!key || seen.has(key)) return;
    seen.add(key);
    options.push({
      regNo: reg,
      carName: rec.carName || reg,
      carId: rec.carId || "",
      vehicleId: rec.vehicleId || null,
      hubId: rec.hubId || "",
    });
  });

  options.sort((a, b) => a.carName.localeCompare(b.carName));

  if (quickSelect) {
    const prev = quickSelect.value;
    quickSelect.innerHTML =
      `<option value="">-- Select Fleet Car or Enter Manually Below --</option>` +
      options
        .map(
          (o) =>
            `<option value="${escapeHtml(o.regNo)}" data-car-name="${escapeHtml(o.carName)}" data-vehicle-id="${escapeHtml(o.vehicleId || "")}" data-car-id="${escapeHtml(o.carId || "")}" data-hub-id="${escapeHtml(o.hubId || "")}">${escapeHtml(o.carName)} (${escapeHtml(o.regNo)})${o.carId ? ` · ${escapeHtml(o.carId)}` : ""}</option>`,
        )
        .join("");
    if (prev && options.some((o) => o.regNo === prev)) {
      quickSelect.value = prev;
    }
  }

  if (filterSelect) {
    const prevFilter = filterSelect.value || "all";
    filterSelect.innerHTML =
      `<option value="all">All Vehicles</option>` +
      options
        .map(
          (o) =>
            `<option value="${escapeHtml(o.regNo)}">${escapeHtml(o.carName)} (${escapeHtml(o.regNo)})</option>`,
        )
        .join("");
    if (prevFilter === "all" || options.some((o) => o.regNo === prevFilter)) {
      filterSelect.value = prevFilter;
    }
  }
}

export function resetServiceForm() {
  editingServiceId = null;
  editingExistingInvoice = null;
  pendingClearInvoice = false;

  const form = $("serviceRecordForm");
  form?.reset();

  if ($("serviceDateInput")) $("serviceDateInput").value = todayYmd();
  if ($("serviceTypeSelect")) $("serviceTypeSelect").value = "Periodic Service";
  if ($("serviceVehicleSelect")) $("serviceVehicleSelect").value = "";
  if ($("serviceInvoiceFileInput")) $("serviceInvoiceFileInput").value = "";

  if ($("serviceFormHeading")) {
    $("serviceFormHeading").textContent = "Tag New Service Record";
  }

  const badge = $("serviceFormModeBadge");
  if (badge) {
    badge.textContent = "Create Mode";
    badge.style.background = "rgba(6, 214, 160, 0.15)";
    badge.style.color = "#06d6a0";
    badge.style.borderColor = "rgba(6, 214, 160, 0.3)";
  }

  if ($("serviceFormSubmitBtn")) {
    $("serviceFormSubmitBtn").textContent = "Tag & Save Service Record";
  }
  if ($("serviceCancelEditBtn")) {
    $("serviceCancelEditBtn").style.display = "none";
  }
  if ($("serviceResetNewBtn")) {
    $("serviceResetNewBtn").style.display = "none";
  }
  const box = $("serviceFormBox");
  if (box) box.style.borderColor = "";

  updateInvoicePreviewUI();
  updateVehicleHistoryHint("");
}

function renderSummaryStats(filteredList) {
  const list = Array.isArray(filteredList) ? filteredList : serviceRecordsData;
  const curYm = todayYmd().slice(0, 7);

  let totalSpend = 0;
  let monthSpend = 0;
  const regs = new Set();

  list.forEach((r) => {
    const amt = Number(r.amount || 0);
    totalSpend += amt;
    if (String(r.serviceDate || "").startsWith(curYm)) {
      monthSpend += amt;
    }
    const key = normalizeReg(r.regNo);
    if (key) regs.add(key);
  });

  if ($("svcStatTotalCount")) $("svcStatTotalCount").textContent = String(list.length);
  if ($("svcStatTotalAmount")) $("svcStatTotalAmount").textContent = formatINR(totalSpend);
  if ($("svcStatMonthAmount")) $("svcStatMonthAmount").textContent = formatINR(monthSpend);
  if ($("svcStatVehicleCount")) $("svcStatVehicleCount").textContent = String(regs.size);
}

function getFilteredRecords() {
  const q = String($("serviceSearchInput")?.value || "").trim().toLowerCase();
  const regFilter = String($("serviceFilterRegSelect")?.value || "all").trim();
  const typeFilter = String($("serviceFilterTypeSelect")?.value || "all").trim();
  const fromDate = String($("serviceFilterFrom")?.value || "").trim();
  const toDate = String($("serviceFilterTo")?.value || "").trim();

  return serviceRecordsData.filter((rec) => {
    if (regFilter !== "all" && normalizeReg(rec.regNo) !== normalizeReg(regFilter)) {
      return false;
    }
    if (typeFilter !== "all" && String(rec.serviceType || "") !== typeFilter) {
      return false;
    }
    const sDate = String(rec.serviceDate || "").slice(0, 10);
    if (fromDate && sDate && sDate < fromDate) return false;
    if (toDate && sDate && sDate > toDate) return false;

    if (q) {
      const hay = [
        rec.recordId,
        rec.carName,
        rec.regNo,
        rec.serviceType,
        rec.note,
        rec.taggedByName,
        rec.taggedByEmail,
        rec.odometerKm,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function renderServiceRecordsTable(page = currentPage) {
  const wrap = $("serviceRecordsTableWrap");
  const paginationEl = $("serviceRecordsPagination");
  if (!wrap) return;

  const filtered = getFilteredRecords();
  renderSummaryStats(filtered);

  if (!filtered.length) {
    wrap.innerHTML = `
      <div style="padding: 36px 20px; text-align: center; color: var(--kr-text-muted, #8e9aa8);">
        ${
          serviceRecordsData.length
            ? "No service records match your current search or filter."
            : "No vehicle service records tagged yet. Use the form above to tag the first service record."
        }
      </div>`;
    if (paginationEl) paginationEl.style.display = "none";
    return;
  }

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / SERVICE_PAGE_SIZE));
  currentPage = Math.min(Math.max(1, page), totalPages);
  const startIdx = (currentPage - 1) * SERVICE_PAGE_SIZE;
  const endIdx = Math.min(startIdx + SERVICE_PAGE_SIZE, totalItems);
  const pageItems = filtered.slice(startIdx, endIdx);

  wrap.innerHTML = `
    <table class="admin-table">
      <thead>
        <tr>
          <th>Record &amp; Date</th>
          <th>Vehicle &amp; Type</th>
          <th>Odo Reading</th>
          <th>Amount</th>
          <th>Service Note</th>
          <th>Invoice Photo</th>
          <th style="text-align: right;">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${pageItems
          .map((rec) => {
            const hasInvoice = Boolean(rec.invoiceUrl || rec.invoiceMediaId);
            const invoiceSource = rec.invoiceUrl || rec.invoiceMediaId || "";
            const invoiceBtn = hasInvoice
              ? `<button type="button" class="btn btn-details admin-service-view-invoice" data-id="${escapeHtml(rec.recordId)}" data-source="${escapeHtml(invoiceSource)}" data-name="${escapeHtml(rec.invoiceName || "Service Invoice")}">
                   View Invoice
                 </button>`
              : `<span style="color: var(--kr-text-muted, #707982); font-size: 12px;">No Photo</span>`;

            const taggedBy = rec.taggedByName || rec.taggedByEmail || "Admin";
            const noteText = rec.note ? escapeHtml(rec.note) : '<span style="color:var(--kr-text-muted);">—</span>';

            return `
              <tr>
                <td>
                  <strong style="color: #4fd7ff; font-family: monospace; font-size: 12.5px;">${escapeHtml(rec.recordId)}</strong>
                  <div style="color: #ffffff; font-weight: 600; font-size: 13px; margin-top: 3px;">${escapeHtml(formatDisplayDate(rec.serviceDate))}</div>
                </td>
                <td>
                  <strong style="color: #ffffff; font-size: 14px;">${escapeHtml(rec.carName)}</strong>
                  <div style="margin-top: 3px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                    <span style="font-family: monospace; font-size: 12px; color: #ffd166; font-weight: 700;">${escapeHtml(rec.regNo)}</span>
                    <span class="service-type-pill">${escapeHtml(rec.serviceType || "Periodic Service")}</span>
                  </div>
                </td>
                <td>
                  <strong style="color: #06d6a0; font-size: 13.5px;">${escapeHtml(formatKm(rec.odometerKm))}</strong>
                </td>
                <td>
                  <strong style="color: #ffffff; font-size: 14.5px;">${escapeHtml(formatINR(rec.amount))}</strong>
                </td>
                <td style="max-width: 280px;">
                  <div style="color: #d6dde6; font-size: 13px; line-height: 1.4; white-space: pre-wrap; word-break: break-word;">${noteText}</div>
                  <div style="color: var(--kr-text-muted, #707982); font-size: 11px; margin-top: 4px;">Tagged by ${escapeHtml(taggedBy)}</div>
                </td>
                <td>${invoiceBtn}</td>
                <td style="text-align: right; white-space: nowrap;">
                  <div style="display: inline-flex; gap: 8px; justify-content: flex-end;">
                    <button type="button" class="admin-upload-replacement-btn admin-service-edit" data-id="${escapeHtml(rec.recordId)}">
                      Edit
                    </button>
                    <button type="button" class="admin-btn-reject admin-service-delete" data-id="${escapeHtml(rec.recordId)}" style="padding: 8px 14px; font-size: 0.78rem;">
                      Delete
                    </button>
                  </div>
                </td>
              </tr>`;
          })
          .join("")}
      </tbody>
    </table>
  `;

  // Pagination footer
  if (paginationEl) {
    if (totalPages <= 1 && totalItems <= SERVICE_PAGE_SIZE) {
      paginationEl.style.display = "flex";
      paginationEl.innerHTML = `<div class="data-pagination__summary">Showing <strong>${startIdx + 1}–${endIdx}</strong> of <strong>${totalItems}</strong> service records</div>`;
    } else {
      paginationEl.style.display = "flex";
      let pageButtons = `<button type="button" class="btn btn-outline btn-sm" data-svc-page="${currentPage - 1}" ${currentPage === 1 ? "disabled" : ""}>Prev</button>`;
      for (let p = 1; p <= totalPages; p++) {
        pageButtons += `<button type="button" class="btn btn-sm ${p === currentPage ? "btn-dark active" : "btn-outline"}" data-svc-page="${p}">${p}</button>`;
      }
      pageButtons += `<button type="button" class="btn btn-outline btn-sm" data-svc-page="${currentPage + 1}" ${currentPage === totalPages ? "disabled" : ""}>Next</button>`;
      paginationEl.innerHTML = `
        <div class="data-pagination__summary">Showing <strong>${startIdx + 1}–${endIdx}</strong> of <strong>${totalItems}</strong> service records</div>
        <div class="data-pagination__actions">${pageButtons}</div>
      `;
      paginationEl.querySelectorAll("[data-svc-page]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const next = Number(btn.dataset.svcPage);
          if (next >= 1 && next <= totalPages) renderServiceRecordsTable(next);
        });
      });
    }
  }

  // Action bindings: View Invoice Photo
  wrap.querySelectorAll(".admin-service-view-invoice").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rec = serviceRecordsData.find((r) => r.recordId === btn.dataset.id);
      const src = btn.dataset.source;
      const fname = btn.dataset.name || "Service Invoice";
      if (!src) return;
      openImageLightbox(
        src,
        rec ? `Service Invoice — ${rec.carName} (${rec.regNo})` : "Service Invoice",
        rec
          ? `${rec.recordId} · ${formatDisplayDate(rec.serviceDate)} · ${formatKm(rec.odometerKm)} · ${formatINR(rec.amount)}`
          : fname,
      );
    });
  });

  // Action bindings: Edit Record
  wrap.querySelectorAll(".admin-service-edit").forEach((btn) => {
    btn.addEventListener("click", () => {
      const rec = serviceRecordsData.find((r) => r.recordId === btn.dataset.id);
      if (!rec) return;
      startEditingRecord(rec);
    });
  });

  // Action bindings: Delete Record
  wrap.querySelectorAll(".admin-service-delete").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const rec = serviceRecordsData.find((r) => r.recordId === btn.dataset.id);
      if (!rec) return;
      if (
        !confirm(
          `Delete service record ${rec.recordId} for ${rec.carName} (${rec.regNo}) from the database?`,
        )
      ) {
        return;
      }
      btn.disabled = true;
      btn.textContent = "Deleting...";
      try {
        await api.delete("/service-records/detail.php", { id: rec.recordId });
        if (editingServiceId === rec.recordId) {
          resetServiceForm();
        }
        setStatusMessage(`Deleted service record ${rec.recordId}.`, false, true);
        broadcastServiceSync();
        await loadServiceRecords();
      } catch (err) {
        alert("Could not delete service record: " + (err.message || err));
        btn.disabled = false;
        btn.textContent = "Delete";
      }
    });
  });
}

function startEditingRecord(rec) {
  editingServiceId = rec.recordId;
  editingExistingInvoice =
    rec.invoiceMediaId || rec.invoiceUrl
      ? {
          invoiceMediaId: rec.invoiceMediaId || null,
          invoiceUrl: rec.invoiceUrl || null,
          invoiceName: rec.invoiceName || null,
        }
      : null;
  pendingClearInvoice = false;

  if ($("serviceVehicleSelect")) {
    const sel = $("serviceVehicleSelect");
    const matchOpt = Array.from(sel.options).find(
      (o) => normalizeReg(o.value) === normalizeReg(rec.regNo),
    );
    sel.value = matchOpt ? matchOpt.value : "";
  }
  if ($("serviceCarNameInput")) $("serviceCarNameInput").value = rec.carName || "";
  if ($("serviceRegNoInput")) $("serviceRegNoInput").value = rec.regNo || "";
  if ($("serviceOdoInput")) $("serviceOdoInput").value = rec.odometerKm ?? "";
  if ($("serviceAmountInput")) $("serviceAmountInput").value = rec.amount ?? "";
  if ($("serviceDateInput")) $("serviceDateInput").value = (rec.serviceDate || todayYmd()).slice(0, 10);
  if ($("serviceTypeSelect")) $("serviceTypeSelect").value = rec.serviceType || "Periodic Service";
  if ($("serviceNoteInput")) $("serviceNoteInput").value = rec.note || "";
  if ($("serviceInvoiceFileInput")) $("serviceInvoiceFileInput").value = "";

  if ($("serviceFormHeading")) {
    $("serviceFormHeading").textContent = `Editing Record ${rec.recordId}`;
  }
  const badge = $("serviceFormModeBadge");
  if (badge) {
    badge.textContent = `Editing ${rec.recordId}`;
    badge.style.background = "rgba(255, 209, 102, 0.15)";
    badge.style.color = "#ffd166";
    badge.style.borderColor = "rgba(255, 209, 102, 0.35)";
  }
  if ($("serviceFormSubmitBtn")) {
    $("serviceFormSubmitBtn").textContent = "Update Service Record";
  }
  if ($("serviceCancelEditBtn")) {
    $("serviceCancelEditBtn").style.display = "inline-block";
  }
  if ($("serviceResetNewBtn")) {
    $("serviceResetNewBtn").style.display = "inline-block";
  }
  const box = $("serviceFormBox");
  if (box) {
    box.style.borderColor = "rgba(255, 209, 102, 0.45)";
    box.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  updateInvoicePreviewUI({ existing: editingExistingInvoice });
  updateVehicleHistoryHint(rec.regNo);
  setStatusMessage(`Editing ${rec.recordId}. Modify fields and click Update Service Record.`);
}

function broadcastServiceSync() {
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel("Kruzly_service_sync");
      ch.postMessage({ type: "SERVICE_RECORD_UPDATED", ts: Date.now() });
      ch.close();
    }
    localStorage.setItem("Kruzly_service_last_sync", String(Date.now()));
  } catch (_) {}
}

export async function loadServiceRecords() {
  const user = getUserFn();
  if (!isAdminUser(user)) {
    return;
  }

  const wrap = $("serviceRecordsTableWrap");
  try {
    const hubId = getHubIdFn();
    const params = { _t: Date.now() };
    if (hubId) params.hub_id = hubId;

    // Ensure fleet vehicles dropdown is hydrated even if tab was opened before loadFleetManagement completed
    let currentVehs = getVehiclesFn();
    if (!currentVehs || currentVehs.length === 0) {
      const vehRes = await api.get("/vehicles", hubId ? { hub_id: hubId } : {}).catch(() => null);
      if (vehRes && Array.isArray(vehRes.vehicles) && vehRes.vehicles.length > 0) {
        populateServiceVehicleDropdowns(vehRes.vehicles);
      } else {
        populateServiceVehicleDropdowns();
      }
    }

    const res = await api.get("/service-records/index.php", params);
    serviceRecordsData = Array.isArray(res.records) ? res.records : [];
    serviceSummaryStats = res.summary || serviceSummaryStats;
    serviceVehicleSummary = res.vehicleSummary || {};

    populateServiceVehicleDropdowns();
    renderServiceRecordsTable(currentPage);

    const activeRegInput = $("serviceRegNoInput")?.value || "";
    if (activeRegInput) {
      updateVehicleHistoryHint(activeRegInput);
    }
  } catch (err) {
    console.error("SERVICE RECORDS LOAD ERROR:", err);
    populateServiceVehicleDropdowns();
    if (wrap) {
      const msg = String(err?.message || err || "");
      const isNotDeployedYet = msg.includes("404") || msg.toLowerCase().includes("not found");
      wrap.innerHTML = `<div style="padding:24px 20px; text-align:center; color:#ffd166;">
        ${
          isNotDeployedYet
            ? "Service Records API endpoints (<code>api/service-records/</code>) are ready in your workspace and need to be uploaded to Hostinger to sync live records."
            : `Could not load service records: ${escapeHtml(msg)}`
        }
      </div>`;
    }
  }
}

export function initialiseServiceRecords(
  vehiclesAccessor,
  userAccessor,
  hubIdAccessor,
) {
  if (typeof vehiclesAccessor === "function") getVehiclesFn = vehiclesAccessor;
  if (typeof userAccessor === "function") getUserFn = userAccessor;
  if (typeof hubIdAccessor === "function") getHubIdFn = hubIdAccessor;

  if (serviceInitialized) return;
  serviceInitialized = true;

  if ($("serviceDateInput") && !$("serviceDateInput").value) {
    $("serviceDateInput").value = todayYmd();
  }

  // Auto-fill Car Name & Registration Number when selecting from Fleet Dropdown
  $("serviceVehicleSelect")?.addEventListener("change", (e) => {
    const sel = e.target;
    const opt = sel.options[sel.selectedIndex];
    if (!opt || !opt.value) {
      updateVehicleHistoryHint("");
      return;
    }
    const carName = opt.dataset.carName || "";
    const regNo = opt.value || "";
    if ($("serviceCarNameInput") && carName) {
      $("serviceCarNameInput").value = carName;
    }
    if ($("serviceRegNoInput")) {
      $("serviceRegNoInput").value = regNo;
    }
    updateVehicleHistoryHint(regNo);
  });

  // Dynamically uppercase & look up history when Registration Number is typed manually
  $("serviceRegNoInput")?.addEventListener("input", (e) => {
    const raw = String(e.target.value || "");
    const upper = raw.toUpperCase();
    if (raw !== upper) {
      const pos = e.target.selectionStart;
      e.target.value = upper;
      if (typeof pos === "number" && e.target.setSelectionRange) {
        try { e.target.setSelectionRange(pos, pos); } catch (_) {}
      }
    }
    updateVehicleHistoryHint(upper.trim());
  });

  // Live invoice file validation & preview
  $("serviceInvoiceFileInput")?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) {
      if (editingExistingInvoice && !pendingClearInvoice) {
        updateInvoicePreviewUI({ existing: editingExistingInvoice });
      } else {
        updateInvoicePreviewUI();
      }
      return;
    }

    if (!isAllowedMediaFile(file, true)) {
      alert("Unsupported invoice format. Please upload JPG, PNG, WEBP, HEIC, or PDF.");
      e.target.value = "";
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      alert("Invoice file exceeds 10 MB limit.");
      e.target.value = "";
      return;
    }

    pendingClearInvoice = false;
    updateInvoicePreviewUI({ file });
  });

  $("serviceInvoiceClearBtn")?.addEventListener("click", () => {
    if ($("serviceInvoiceFileInput")) $("serviceInvoiceFileInput").value = "";
    pendingClearInvoice = Boolean(editingExistingInvoice);
    updateInvoicePreviewUI();
  });

  $("serviceCancelEditBtn")?.addEventListener("click", () => {
    resetServiceForm();
    setStatusMessage("Edit cancelled. Switched back to Create Mode.");
  });

  $("serviceResetNewBtn")?.addEventListener("click", () => {
    resetServiceForm();
    setStatusMessage("Ready to tag a new service record.");
  });

  // Submit handler (Upload Invoice Photo -> Save/Update Service Record in DB)
  $("serviceRecordForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();

    const user = getUserFn();
    if (!isAdminUser(user)) {
      alert("Access denied. Only Administrator accounts can tag service records.");
      return;
    }

    const carName = String($("serviceCarNameInput")?.value || "").trim();
    const regNo = String($("serviceRegNoInput")?.value || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
    const odoVal = $("serviceOdoInput")?.value;
    const amountVal = $("serviceAmountInput")?.value;
    const serviceDate = String($("serviceDateInput")?.value || "").trim() || todayYmd();
    const serviceType = String($("serviceTypeSelect")?.value || "Periodic Service").trim();
    const note = String($("serviceNoteInput")?.value || "").trim();
    const file = $("serviceInvoiceFileInput")?.files?.[0] || null;

    if (!carName || !regNo) {
      setStatusMessage("Car Name and Registration Number are required.", true);
      return;
    }
    if (odoVal === "" || !Number.isFinite(Number(odoVal)) || Number(odoVal) < 0) {
      setStatusMessage("Please enter a valid Odometer reading (km >= 0).", true);
      return;
    }
    if (amountVal === "" || !Number.isFinite(Number(amountVal)) || Number(amountVal) < 0) {
      setStatusMessage("Please enter a valid Service Amount (>= 0).", true);
      return;
    }

    const submitBtn = $("serviceFormSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    try {
      let invoiceMediaId = editingExistingInvoice?.invoiceMediaId || null;
      let invoiceUrl = editingExistingInvoice?.invoiceUrl || null;
      let invoiceName = editingExistingInvoice?.invoiceName || null;

      if (pendingClearInvoice && !file) {
        invoiceMediaId = null;
        invoiceUrl = null;
        invoiceName = null;
      }

      if (file) {
        setStatusMessage("Uploading service invoice photo to secure Admin vault...");
        const fd = new FormData();
        fd.append("file", file);
        fd.append("category", "service_invoice");
        fd.append("relatedId", editingServiceId || regNo);
        const uploadRes = await api.upload("/media/upload", fd);
        invoiceMediaId = uploadRes.mediaId || uploadRes.id || null;
        invoiceUrl = uploadRes.url || uploadRes.mediaUrl || null;
        invoiceName = uploadRes.originalName || file.name;
      }

      // Resolve vehicle/hub metadata from selected dropdown or vehicle list
      const selOpt = $("serviceVehicleSelect")?.selectedOptions?.[0];
      const vehicleId = selOpt?.dataset?.vehicleId ? Number(selOpt.dataset.vehicleId) : null;
      const carId = selOpt?.dataset?.carId || null;
      const hubId = selOpt?.dataset?.hubId
        ? Number(selOpt.dataset.hubId)
        : getHubIdFn()
          ? Number(getHubIdFn())
          : null;

      const payload = {
        carName,
        regNo,
        vehicleId: vehicleId || undefined,
        carId: carId || undefined,
        hubId: hubId || undefined,
        odometerKm: Math.round(Number(odoVal)),
        amount: Math.round(Number(amountVal) * 100) / 100,
        serviceDate,
        serviceType,
        note,
        invoiceMediaId,
        invoiceUrl,
        invoiceName,
        clearInvoice: pendingClearInvoice && !file ? 1 : 0,
      };

      const isEditing = editingServiceId !== null;
      setStatusMessage(
        isEditing
          ? `Updating service record ${editingServiceId}...`
          : `Saving service tag for ${carName} (${regNo})...`,
      );

      let savedRes;
      if (isEditing) {
        savedRes = await api.put("/service-records/detail.php", payload, {
          id: editingServiceId,
        });
      } else {
        savedRes = await api.post("/service-records/index.php", payload);
      }

      const savedId = savedRes?.record?.recordId || editingServiceId || "";
      resetServiceForm();
      setStatusMessage(
        isEditing
          ? `Service record ${savedId} updated & synced to database.`
          : `Service record ${savedId} tagged & saved to database.`,
        false,
        true,
      );
      broadcastServiceSync();
      await loadServiceRecords();
    } catch (err) {
      console.error("SERVICE RECORD SAVE ERROR:", err);
      setStatusMessage(`Save failed: ${err.message || err}`, true);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Live filter & search listeners
  const triggerFilter = () => renderServiceRecordsTable(1);
  $("serviceSearchInput")?.addEventListener("input", triggerFilter);
  $("serviceFilterRegSelect")?.addEventListener("change", triggerFilter);
  $("serviceFilterTypeSelect")?.addEventListener("change", triggerFilter);
  $("serviceFilterFrom")?.addEventListener("change", triggerFilter);
  $("serviceFilterTo")?.addEventListener("change", triggerFilter);

  $("serviceFilterResetBtn")?.addEventListener("click", () => {
    if ($("serviceSearchInput")) $("serviceSearchInput").value = "";
    if ($("serviceFilterRegSelect")) $("serviceFilterRegSelect").value = "all";
    if ($("serviceFilterTypeSelect")) $("serviceFilterTypeSelect").value = "all";
    if ($("serviceFilterFrom")) $("serviceFilterFrom").value = "";
    if ($("serviceFilterTo")) $("serviceFilterTo").value = "";
    renderServiceRecordsTable(1);
  });

  $("serviceRefreshBtn")?.addEventListener("click", () => loadServiceRecords());

  // Cross-tab live synchronization
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel("Kruzly_service_sync");
      ch.onmessage = (evt) => {
        if (evt?.data?.type === "SERVICE_RECORD_UPDATED") {
          loadServiceRecords();
        }
      };
    }
    window.addEventListener("storage", (e) => {
      if (e.key === "Kruzly_service_last_sync") {
        loadServiceRecords();
      }
    });
  } catch (_) {}
}
