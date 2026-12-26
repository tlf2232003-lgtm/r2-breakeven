(function () {
  "use strict";

  const CFG = window.R2BE_CONFIG || {
    productName: "R2BreakEven",
    priceUsd: 15,
    priceLabel: "$15 one-time",
    checkoutUrl: "",
    proCodePrefix: "R2BE-PRO-",
    proPreunlocked: false,
  };

  const STORAGE_KEY = "r2breakeven_state_v1";
  const R2_OLD_RATE = 0.015;
  const R2_NEW_RATE = 0.0185;
  const R2_CLASS_A_PER_M = 4.50;
  const R2_CLASS_B_PER_M = 0.36;
  const CR_READ_PER_M = 0.36;
  const CR_WRITE_PER_M = 4.50;

  // All competitor rates are editable reference values (never hardcoded as guaranteed live quotes)
  const DEFAULT_PROVIDERS = [
    {
      id: "r2-new",
      name: "Cloudflare R2 Standard (New $0.0185/GB-mo)",
      type: "baseline",
      storagePerGb: 0.0185,
      egressPerGb: 0.0,
      freeStorageGb: 10,
      freeEgressMult: 0,
      minMonthly: 0,
      note: "Official new rate ($0.0185/GB-mo, +23.3%). Egress $0; Class A/B ops & IA unchanged.",
    },
    {
      id: "backblaze-b2",
      name: "Backblaze B2 (Editable)",
      type: "alt",
      storagePerGb: 0.006,
      egressPerGb: 0.01,
      freeStorageGb: 10,
      freeEgressMult: 3,
      minMonthly: 0,
      note: "Editable reference ($0.006/GB-mo, $0.01/GB egress above 3x avg storage). Edit to match your plan.",
    },
    {
      id: "wasabi",
      name: "Wasabi Hot Cloud Storage (Editable)",
      type: "alt",
      storagePerGb: 0.00699,
      egressPerGb: 0.0,
      freeStorageGb: 0,
      freeEgressMult: 0,
      minMonthly: 6.99,
      note: "Editable reference ($6.99/TB-mo, 1 TB min & 90-day object min; egress policy subject to fair-use terms).",
    },
    {
      id: "aws-s3",
      name: "AWS S3 Standard (Editable)",
      type: "alt",
      storagePerGb: 0.023,
      egressPerGb: 0.09,
      freeStorageGb: 0,
      freeEgressMult: 0,
      minMonthly: 0,
      note: "Editable reference ($0.023/GB-mo, $0.09/GB internet egress). Edit for your region or CloudFront pricing.",
    },
    {
      id: "hetzner-obj",
      name: "Hetzner Object Storage (Editable)",
      type: "alt",
      storagePerGb: 0.0055,
      egressPerGb: 0.0011,
      freeStorageGb: 0,
      freeEgressMult: 0,
      minMonthly: 5.5,
      note: "Editable reference (EUR/USD varies by VAT; includes base 1 TB bundle). Adjust to your invoice.",
    },
    {
      id: "do-spaces",
      name: "DigitalOcean Spaces (Editable)",
      type: "alt",
      storagePerGb: 0.02,
      egressPerGb: 0.01,
      freeStorageGb: 0,
      freeEgressMult: 0,
      minMonthly: 5.0,
      note: "Editable reference ($5/mo base includes 250 GB + 1 TB transfer; overage $0.02/GB & $0.01/GB).",
    },
  ];

  const SAMPLE_CSV = [
    "bucket,storage_gb,egress_gb,class_a_million,class_b_million,notes",
    "public-media-cdn,2500,18000,1.2,45.0,High egress video/image assets",
    "db-nightly-backups,4000,80,0.5,0.2,Cold archival backups - very low egress",
    "user-uploads-prod,1200,3200,2.8,18.5,Active app uploads",
    "ml-training-datasets,6500,450,0.3,1.1,Large storage with low external egress",
    "static-build-artifacts,350,900,0.9,8.0,CI/CD release bundles",
    "audit-logs-cold,1800,15,0.4,0.1,Compliance archive - candidate for R2 IA or alt",
  ].join("\n");

  let state = {
    cohort: "existing_payg", // new_payg | existing_payg | contract
    storageGb: 2000,
    egressGb: 3000,
    classAM: 1.0,
    classBM: 10.0,
    cacheReserveGb: 500,
    cacheReadsM: 5.0,
    cacheWritesM: 0.5,
    providers: JSON.parse(JSON.stringify(DEFAULT_PROVIDERS)),
    csvRows: [],
    proUnlocked: Boolean(CFG.proPreunlocked),
    proCode: "",
  };

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          state = Object.assign(state, parsed);
          if (!Array.isArray(state.providers) || !state.providers.length) {
            state.providers = JSON.parse(JSON.stringify(DEFAULT_PROVIDERS));
          }
          if (CFG.proPreunlocked) state.proUnlocked = true;
        }
      }
    } catch (_) {
      // ignore
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // ignore
    }
  }

  function fmtUsd(n) {
    const v = Number.isFinite(n) ? n : 0;
    return "$" + v.toFixed(2);
  }

  function calcR2Monthly(storageGb, classAM, classBM, ratePerGb) {
    const billableGb = Math.max(0, storageGb - 10);
    const storageCost = billableGb * ratePerGb;
    const opsA = Math.max(0, classAM - 1) * R2_CLASS_A_PER_M;
    const opsB = Math.max(0, classBM - 10) * R2_CLASS_B_PER_M;
    return storageCost + opsA + opsB;
  }

  function calcCacheReserveMonthly(crGb, readsM, writesM, ratePerGb) {
    const storage = Math.max(0, crGb) * ratePerGb;
    const ops = Math.max(0, readsM) * CR_READ_PER_M + Math.max(0, writesM) * CR_WRITE_PER_M;
    return storage + ops;
  }

  function calcProviderMonthly(p, storageGb, egressGb, classAM, classBM) {
    if (p.id === "r2-new") {
      return calcR2Monthly(storageGb, classAM, classBM, p.storagePerGb);
    }
    const billStorage = Math.max(0, storageGb - (Number(p.freeStorageGb) || 0));
    const freeEgress = (Number(p.freeEgressMult) || 0) * storageGb;
    const billEgress = Math.max(0, egressGb - freeEgress);
    const raw = billStorage * (Number(p.storagePerGb) || 0) + billEgress * (Number(p.egressPerGb) || 0);
    return Math.max(Number(p.minMonthly) || 0, raw);
  }

  // Exact egress GB/month where editable competitor equals R2 New monthly cost
  function calcBreakEvenEgressGb(p, storageGb, r2NewMonthly) {
    if (p.id === "r2-new") return null;
    const eRate = Number(p.egressPerGb) || 0;
    const billStorage = Math.max(0, storageGb - (Number(p.freeStorageGb) || 0));
    const baseStorageCost = Math.max(Number(p.minMonthly) || 0, billStorage * (Number(p.storagePerGb) || 0));
    if (baseStorageCost >= r2NewMonthly) return 0; // R2 already cheaper even at 0 egress
    if (eRate <= 0) return Infinity; // Competitor has $0 egress and cheaper storage
    const freeEgress = (Number(p.freeEgressMult) || 0) * storageGb;
    return freeEgress + (r2NewMonthly - baseStorageCost) / eRate;
  }

  function getCohortNewMonths2027(cohort) {
    if (cohort === "new_payg") return 12; // Effective Jan 1, 2027 (all 12 months)
    if (cohort === "existing_payg") return 9.5; // Old rate Jan 1 - Mar 15 (~2.5 mo), new rate Mar 16 - Dec 31 (~9.5 mo)
    return 0; // Contract keeps contracted rate until renewal
  }

  function syncInputs() {
    document.getElementById("cohort").value = state.cohort;
    document.getElementById("storageGb").value = state.storageGb;
    document.getElementById("egressGb").value = state.egressGb;
    document.getElementById("classAM").value = state.classAM;
    document.getElementById("classBM").value = state.classBM;
    document.getElementById("cacheReserveGb").value = state.cacheReserveGb;
    document.getElementById("cacheReadsM").value = state.cacheReadsM;
    document.getElementById("cacheWritesM").value = state.cacheWritesM;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function render() {
    const sGb = Math.max(0, Number(state.storageGb) || 0);
    const eGb = Math.max(0, Number(state.egressGb) || 0);
    const cA = Math.max(0, Number(state.classAM) || 0);
    const cB = Math.max(0, Number(state.classBM) || 0);
    const crGb = Math.max(0, Number(state.cacheReserveGb) || 0);
    const crR = Math.max(0, Number(state.cacheReadsM) || 0);
    const crW = Math.max(0, Number(state.cacheWritesM) || 0);

    const r2OldMo = calcR2Monthly(sGb, cA, cB, R2_OLD_RATE);
    const r2NewMo = calcR2Monthly(sGb, cA, cB, R2_NEW_RATE);
    const crOldMo = calcCacheReserveMonthly(crGb, crR, crW, R2_OLD_RATE);
    const crNewMo = calcCacheReserveMonthly(crGb, crR, crW, R2_NEW_RATE);

    const totalOldMo = r2OldMo + crOldMo;
    const totalNewMo = r2NewMo + crNewMo;
    const monthlyDelta = totalNewMo - totalOldMo;

    const newMonths = getCohortNewMonths2027(state.cohort);
    const oldMonths = 12 - newMonths;
    const blended2027 = totalOldMo * oldMonths + totalNewMo * newMonths;
    const delta2027 = blended2027 - totalOldMo * 12;

    // Update KPIs
    document.getElementById("kpiMonthlyNew").textContent = fmtUsd(totalNewMo) + "/mo";
    document.getElementById("kpiMonthlyDelta").textContent =
      `+${fmtUsd(monthlyDelta)}/mo vs old $0.015 rate (R2: ${fmtUsd(r2NewMo)}, Cache Reserve: ${fmtUsd(crNewMo)})`;

    document.getElementById("kpi2027Total").textContent = fmtUsd(blended2027);
    document.getElementById("kpi2027Sub").textContent =
      state.cohort === "new_payg"
        ? `New/Resubscribing PAYG: +${fmtUsd(delta2027)} in 2027 (12 mo at $0.0185)`
        : state.cohort === "existing_payg"
          ? `Existing PAYG: +${fmtUsd(delta2027)} in 2027 (old rate thru Mar 15, ~9.5 mo new)`
          : "Contract customer: keeps contracted rate until renewal";

    const ratio = sGb > 0 ? eGb / sGb : 0;
    document.getElementById("kpiRatio").textContent = ratio.toFixed(2) + "x";
    document.getElementById("kpiRatioSub").textContent =
      ratio >= 1.5
        ? "High egress-to-storage ratio: R2 $0 egress strongly favors staying"
        : ratio >= 0.4
          ? "Moderate egress: compare editable rates below"
          : "Low egress archive: consider R2 Infrequent Access or editable low-storage alt";

    // Cohort banner
    const banner = document.getElementById("cohortBanner");
    if (state.cohort === "new_payg") {
      banner.className = "banner warn";
      banner.textContent =
        "New or resubscribing PAYG account: $0.0185/GB-month applies immediately on Jan 1, 2027 for both R2 Standard and standalone Cache Reserve. Infrequent Access, Class A/B ops, Cache Reserve reads ($0.36/M) & writes ($4.50/M), and Smart Shield Advanced are unaffected.";
    } else if (state.cohort === "existing_payg") {
      banner.className = "banner safe";
      banner.textContent =
        "Existing PAYG account (subscribed before Jan 1, 2027): keeps $0.015/GB-month until Mar 15, 2027. You have ~2.5 months in 2027 to audit buckets, move cold objects to R2 Infrequent Access, or test editable alternatives.";
    } else {
      banner.className = "banner safe";
      banner.textContent =
        "Contract / Enterprise customer: existing contracted pricing remains unchanged until your contract renewal date.";
    }

    // Comparison table (comparing R2 storage+ops vs editable competitors; Cache Reserve shown separately above)
    const rows = state.providers.map((p) => {
      const mo = calcProviderMonthly(p, sGb, eGb, cA, cB);
      const beGb = calcBreakEvenEgressGb(p, sGb, r2NewMo);
      return { p, mo, yr: mo * 12, beGb, diffYr: (r2NewMo - mo) * 12 };
    });

    let best = rows[0];
    rows.forEach((r) => {
      if (r.mo < best.mo) best = r;
    });

    document.getElementById("kpiBest").textContent = fmtUsd(best.mo) + "/mo";
    document.getElementById("kpiBestSub").textContent =
      best.p.id === "r2-new"
        ? "Cloudflare R2 remains lowest-cost at this egress level"
        : `${best.p.name} (est. ${fmtUsd(best.diffYr)}/yr vs R2 New)`;

    const tbody = document.getElementById("providerTableBody");
    tbody.innerHTML = "";
    rows.forEach((r) => {
      const p = r.p;
      const isBase = p.id === "r2-new";
      const isBest = best.p.id === p.id;
      const tr = document.createElement("tr");
      if (isBase) tr.className = "baseline-row";
      else if (isBest) tr.className = "best-row";

      let beText = "Baseline";
      if (!isBase) {
        if (r.beGb === 0) beText = "0 GB (R2 cheaper)";
        else if (!Number.isFinite(r.beGb)) beText = "No egress fee";
        else beText = `${Math.round(r.beGb).toLocaleString()} GB/mo (${(sGb > 0 ? r.beGb / sGb : 0).toFixed(2)}x)`;
      }

      const badges =
        (isBase ? '<span class="tag baseline">R2 New</span>' : "") +
        (isBest ? '<span class="tag best">Lowest Cost</span>' : "");

      tr.innerHTML = `
        <td>
          <strong>${escapeHtml(p.name)}</strong>${badges}
          <div style="font-size:0.78rem;color:var(--muted);margin-top:2px;">${escapeHtml(p.note)}</div>
        </td>
        <td><input class="tbl-num" type="number" step="0.0005" min="0" data-pid="${p.id}" data-field="storagePerGb" value="${p.storagePerGb}" aria-label="${p.name} storage per GB"></td>
        <td><input class="tbl-num" type="number" step="0.001" min="0" data-pid="${p.id}" data-field="egressPerGb" value="${p.egressPerGb}" aria-label="${p.name} egress per GB"></td>
        <td class="num">${fmtUsd(r.mo)}</td>
        <td class="num">${fmtUsd(r.yr)}</td>
        <td class="num">${beText}</td>
      `;
      tbody.appendChild(tr);
    });

    renderCsvTable();
    renderProSection();
    saveState();
  }

  function parseCsvText(text) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
    const idx = (names) => header.findIndex((h) => names.some((n) => h.includes(n)));
    const iBucket = idx(["bucket", "name", "service"]);
    const iStorage = idx(["storage", "gb", "size"]);
    const iEgress = idx(["egress", "transfer", "bandwidth", "download"]);
    const iA = idx(["class_a", "classa", "write", "put"]);
    const iB = idx(["class_b", "classb", "read", "get"]);
    const iNotes = idx(["note", "desc", "comment"]);

    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      if (!cols.length) continue;
      out.push({
        bucket: iBucket >= 0 ? cols[iBucket] || `bucket-${i}` : cols[0] || `bucket-${i}`,
        storageGb: Math.max(0, Number(cols[iStorage >= 0 ? iStorage : 1]) || 0),
        egressGb: Math.max(0, Number(cols[iEgress >= 0 ? iEgress : 2]) || 0),
        classAM: Math.max(0, Number(cols[iA >= 0 ? iA : 3]) || 0),
        classBM: Math.max(0, Number(cols[iB >= 0 ? iB : 4]) || 0),
        notes: iNotes >= 0 ? cols[iNotes] || "" : "",
      });
    }
    return out;
  }

  function renderCsvTable() {
    const tbody = document.getElementById("csvTableBody");
    const summaryEl = document.getElementById("csvSummary");
    tbody.innerHTML = "";
    if (!state.csvRows.length) {
      summaryEl.textContent = "No CSV loaded yet. Upload a local usage CSV or click 'Load Sample Multi-Bucket CSV' to test 100% offline.";
      return;
    }

    const limit = state.proUnlocked ? state.csvRows.length : Math.min(5, state.csvRows.length);
    const alts = state.providers.filter((p) => p.id !== "r2-new");
    let sumOld = 0;
    let sumNew = 0;
    let sumBestAlt = 0;

    state.csvRows.slice(0, limit).forEach((row) => {
      const oldMo = calcR2Monthly(row.storageGb, row.classAM, row.classBM, R2_OLD_RATE);
      const newMo = calcR2Monthly(row.storageGb, row.classAM, row.classBM, R2_NEW_RATE);
      let bestAlt = alts[0];
      let bestMo = calcProviderMonthly(bestAlt, row.storageGb, row.egressGb, row.classAM, row.classBM);
      alts.forEach((a) => {
        const m = calcProviderMonthly(a, row.storageGb, row.egressGb, row.classAM, row.classBM);
        if (m < bestMo) {
          bestMo = m;
          bestAlt = a;
        }
      });

      sumOld += oldMo;
      sumNew += newMo;
      sumBestAlt += Math.min(newMo, bestMo);

      const ratio = row.storageGb > 0 ? row.egressGb / row.storageGb : 0;
      let rec = "Keep R2 Standard";
      let tagClass = "best";
      if (bestMo < newMo * 0.85) {
        rec = ratio < 0.2 ? "Move to R2 IA or " + bestAlt.name.split(" (")[0] : "Evaluate " + bestAlt.name.split(" (")[0];
        tagClass = "move";
      }

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><strong>${escapeHtml(row.bucket)}</strong><div style="font-size:0.76rem;color:var(--muted);">${escapeHtml(row.notes)}</div></td>
        <td class="num">${row.storageGb.toLocaleString()} GB</td>
        <td class="num">${row.egressGb.toLocaleString()} GB (${ratio.toFixed(2)}x)</td>
        <td class="num">${fmtUsd(oldMo)} → ${fmtUsd(newMo)}</td>
        <td>${escapeHtml(bestAlt.name.split(" (")[0])} (${fmtUsd(bestMo)})</td>
        <td><span class="tag ${tagClass}">${escapeHtml(rec)}</span></td>
      `;
      tbody.appendChild(tr);
    });

    const hiddenCount = state.csvRows.length - limit;
    summaryEl.textContent =
      `Analyzed ${limit} of ${state.csvRows.length} buckets offline — R2 Old ${fmtUsd(sumOld)}/mo → R2 New ${fmtUsd(sumNew)}/mo (+${fmtUsd(sumNew - sumOld)}/mo). Optimal mixed routing: ${fmtUsd(sumBestAlt)}/mo.` +
      (hiddenCount > 0 ? ` (${hiddenCount} more buckets available in Pro)` : "");
  }

  function renderProSection() {
    const badge = document.getElementById("proStatusBadge");
    const proExports = document.getElementById("proExportsArea");
    const unlockArea = document.getElementById("proUnlockArea");
    const buyBtn = document.getElementById("buyProBtn");

    if (buyBtn) {
      if (CFG.checkoutUrl) {
        buyBtn.href = CFG.checkoutUrl;
        buyBtn.textContent = `Get Offline Pro ZIP (${CFG.priceLabel})`;
      } else {
        buyBtn.href = "#pro-section";
        buyBtn.textContent = `Pro Offline Bundle (${CFG.priceLabel} — Checkout Link Pending)`;
      }
    }

    if (state.proUnlocked) {
      badge.textContent = "PRO UNLOCKED";
      badge.className = "pill good";
      proExports.style.display = "block";
      unlockArea.style.display = "none";
    } else {
      badge.textContent = `FREE MODE — PRO ${CFG.priceLabel}`;
      badge.className = "pill warn";
      proExports.style.display = "none";
      unlockArea.style.display = "block";
    }
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime || "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function buildMarkdownMemo(includeAllBuckets) {
    const sGb = state.storageGb;
    const eGb = state.egressGb;
    const r2Old = calcR2Monthly(sGb, state.classAM, state.classBM, R2_OLD_RATE);
    const r2New = calcR2Monthly(sGb, state.classAM, state.classBM, R2_NEW_RATE);
    const crOld = calcCacheReserveMonthly(state.cacheReserveGb, state.cacheReadsM, state.cacheWritesM, R2_OLD_RATE);
    const crNew = calcCacheReserveMonthly(state.cacheReserveGb, state.cacheReadsM, state.cacheWritesM, R2_NEW_RATE);

    const lines = [
      "# R2BreakEven — Cloudflare R2 & Cache Reserve Pricing Impact Report",
      "",
      `- Generated: ${new Date().toISOString().slice(0, 10)} (100% offline)`,
      `- Account Cohort: ${state.cohort} (New/Resubscribing PAYG: Jan 1, 2027; Existing PAYG: old $0.015 rate thru Mar 15, 2027; Contract: unchanged until renewal)`,
      `- Workload: ${sGb} GB R2 Standard, ${eGb} GB egress/mo, ${state.classAM}M Class A, ${state.classBM}M Class B; Cache Reserve: ${state.cacheReserveGb} GB (${state.cacheReadsM}M reads, ${state.cacheWritesM}M writes)`,
      `- R2 Standard Monthly: ${fmtUsd(r2Old)} → ${fmtUsd(r2New)} (+${fmtUsd(r2New - r2Old)}/mo)`,
      `- Cache Reserve Monthly: ${fmtUsd(crOld)} → ${fmtUsd(crNew)} (+${fmtUsd(crNew - crOld)}/mo; reads $0.36/M & writes $4.50/M unchanged; Smart Shield Advanced unaffected)`,
      "",
      "## Editable Provider Comparison (Monthly / Annual / Egress Break-Even)",
      "",
      "| Provider | Storage $/GB | Egress $/GB | Monthly | Annual | Break-Even Egress |",
      "|---|---:|---:|---:|---:|---|",
    ];
    state.providers.forEach((p) => {
      const mo = calcProviderMonthly(p, sGb, eGb, state.classAM, state.classBM);
      const be = calcBreakEvenEgressGb(p, sGb, r2New);
      const beStr = p.id === "r2-new" ? "Baseline" : be === 0 ? "0 GB" : !Number.isFinite(be) ? "No egress fee" : `${Math.round(be)} GB/mo`;
      lines.push(`| ${p.name} | ${p.storagePerGb} | ${p.egressPerGb} | ${fmtUsd(mo)} | ${fmtUsd(mo * 12)} | ${beStr} |`);
    });

    if (includeAllBuckets && state.csvRows.length) {
      lines.push("", "## Multi-Bucket Offline CSV Analysis (Pro)", "");
      lines.push("| Bucket | Storage GB | Egress GB | R2 Old/mo | R2 New/mo |");
      lines.push("|---|---:|---:|---:|---:|");
      state.csvRows.forEach((r) => {
        const o = calcR2Monthly(r.storageGb, r.classAM, r.classBM, R2_OLD_RATE);
        const n = calcR2Monthly(r.storageGb, r.classAM, r.classBM, R2_NEW_RATE);
        lines.push(`| ${r.bucket} | ${r.storageGb} | ${r.egressGb} | ${fmtUsd(o)} | ${fmtUsd(n)} |`);
      });
    }
    return lines.join("\n");
  }

  function buildDecisionCsv() {
    const alts = state.providers.filter((p) => p.id !== "r2-new");
    const rows = [["Bucket", "Storage_GB", "Egress_GB", "R2_Old_Mo", "R2_New_Mo", "Monthly_Delta", "Best_Editable_Alt", "Best_Alt_Mo"]];
    const src = state.csvRows.length
      ? state.csvRows
      : [{ bucket: "primary-workload", storageGb: state.storageGb, egressGb: state.egressGb, classAM: state.classAM, classBM: state.classBM }];
    src.forEach((r) => {
      const o = calcR2Monthly(r.storageGb, r.classAM, r.classBM, R2_OLD_RATE);
      const n = calcR2Monthly(r.storageGb, r.classAM, r.classBM, R2_NEW_RATE);
      let bestAlt = alts[0];
      let bestMo = calcProviderMonthly(bestAlt, r.storageGb, r.egressGb, r.classAM, r.classBM);
      alts.forEach((a) => {
        const m = calcProviderMonthly(a, r.storageGb, r.egressGb, r.classAM, r.classBM);
        if (m < bestMo) { bestMo = m; bestAlt = a; }
      });
      rows.push([
        `"${r.bucket.replace(/"/g, '""')}"`,
        r.storageGb,
        r.egressGb,
        o.toFixed(2),
        n.toFixed(2),
        (n - o).toFixed(2),
        `"${bestAlt.name.replace(/"/g, '""')}"`,
        bestMo.toFixed(2),
      ]);
    });
    return rows.map((x) => x.join(",")).join("\n");
  }

  function buildCutoffIcs() {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//R2BreakEven//Offline Cloudflare R2 Pricing Tool//EN",
      "BEGIN:VEVENT",
      "UID:r2be-jan1-2027@offline.local",
      `DTSTAMP:${stamp}`,
      "DTSTART;VALUE=DATE:20270101",
      "SUMMARY:Cloudflare R2 & Cache Reserve New PAYG Rate ($0.0185/GB-mo)",
      "DESCRIPTION:Effective Jan 1, 2027 for new or resubscribing PAYG accounts. Existing PAYG accounts keep $0.015/GB-mo until Mar 15, 2027.",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:r2be-mar15-2027@offline.local",
      `DTSTAMP:${stamp}`,
      "DTSTART;VALUE=DATE:20270315",
      "SUMMARY:Cloudflare R2 & Cache Reserve Existing PAYG Transition ($0.0185/GB-mo)",
      "DESCRIPTION:Last day of $0.015/GB-mo for existing PAYG accounts subscribed before Jan 1, 2027. Finalize cold-bucket Infrequent Access lifecycle rules or alternative routing before cutoff.",
      "BEGIN:VALARM",
      "TRIGGER:-P14D",
      "ACTION:DISPLAY",
      "DESCRIPTION:14 days before existing PAYG R2 rate moves to $0.0185/GB-mo",
      "END:VALARM",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  }

  function wireEvents() {
    ["cohort", "storageGb", "egressGb", "classAM", "classBM", "cacheReserveGb", "cacheReadsM", "cacheWritesM"].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("input", () => {
        state[id] = id === "cohort" ? el.value : Math.max(0, Number(el.value) || 0);
        render();
      });
    });

    document.getElementById("providerTableBody").addEventListener("input", (e) => {
      const inp = e.target;
      if (!inp.dataset || !inp.dataset.pid) return;
      const p = state.providers.find((x) => x.id === inp.dataset.pid);
      if (!p) return;
      p[inp.dataset.field] = Math.max(0, Number(inp.value) || 0);
      render();
    });

    document.getElementById("resetRatesBtn").addEventListener("click", () => {
      state.providers = JSON.parse(JSON.stringify(DEFAULT_PROVIDERS));
      render();
    });

    document.getElementById("loadSampleCsvBtn").addEventListener("click", () => {
      document.getElementById("csvPaste").value = SAMPLE_CSV;
      state.csvRows = parseCsvText(SAMPLE_CSV);
      render();
    });

    document.getElementById("parseCsvBtn").addEventListener("click", () => {
      const txt = document.getElementById("csvPaste").value || "";
      state.csvRows = parseCsvText(txt);
      render();
    });

    document.getElementById("csvFileInput").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || "");
        document.getElementById("csvPaste").value = text;
        state.csvRows = parseCsvText(text);
        render();
      };
      reader.readAsText(file);
    });

    document.getElementById("exportMdBtn").addEventListener("click", () => {
      downloadFile("r2breakeven-summary.md", buildMarkdownMemo(false), "text/markdown;charset=utf-8");
    });
    document.getElementById("printBtn").addEventListener("click", () => window.print());

    document.getElementById("unlockProBtn").addEventListener("click", () => {
      const val = (document.getElementById("proCodeInput").value || "").trim().toUpperCase();
      const msg = document.getElementById("proUnlockMsg");
      if (/^R2BE-PRO-[A-Z0-9]{4,}$/.test(val)) {
        state.proUnlocked = true;
        state.proCode = val;
        msg.textContent = "Pro unlocked locally in your browser.";
        render();
      } else {
        msg.textContent = "Enter a valid code matching R2BE-PRO-XXXX (or use the pre-unlocked Pro offline ZIP).";
      }
    });

    document.getElementById("exportProMdBtn").addEventListener("click", () => {
      downloadFile("r2breakeven-full-memo.md", buildMarkdownMemo(true), "text/markdown;charset=utf-8");
    });
    document.getElementById("exportProCsvBtn").addEventListener("click", () => {
      downloadFile("r2breakeven-bucket-matrix.csv", buildDecisionCsv(), "text/csv;charset=utf-8");
    });
    document.getElementById("exportProIcsBtn").addEventListener("click", () => {
      downloadFile("r2breakeven-cutoffs-2027.ics", buildCutoffIcs(), "text/calendar;charset=utf-8");
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    loadState();
    syncInputs();
    wireEvents();
    render();
  });
})();
