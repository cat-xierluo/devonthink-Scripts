// MinerU PDF → Markdown core (shareable)
// - Paste this into DEVONthink Smart Rule directly OR use with 2MD.public.js loader.
// - Fill in API_TOKEN below before running.
// - LOG_LEVEL controls how noisy logs are: 'low' | 'medium' | 'high'.

function performsmartrule(theRecords) {
  // ===== User Config =====
  const API_BASE   = "https://mineru.net/api/v4";
  const API_TOKEN  = ""; // REQUIRED: your API token, e.g. "eyJ..."
  const USER_TOKEN = ""; // Optional per-tenant user token; leave empty if not needed

  // MinerU options
  const ENABLE_OCR     = true;   // OCR
  const ENABLE_TABLE   = true;   // tables
  const ENABLE_FORMULA = false;  // formulas
  const LANGUAGE_CODE  = "ch";   // language code
  const ALLOWED_EXTS = ["pdf","doc","docx","ppt","pptx","png","jpg","jpeg"]; // supported extensions

  // Poll control
  const POLL_MAX   = 60; // max polls
  const POLL_SLEEP = 3;  // seconds between polls

  // Logging level: 'low' (errors only) | 'medium' (milestones) | 'high' (detailed)
  const LOG_LEVEL = 'low';
  const LOG_POLL_EVERY = 5; // for 'medium': print state every N polls

  // Concurrency guard (single-instance lock) to avoid UI lag on bulk imports
  const LOCK_PATH     = "/tmp/mineru_js.lockdir";
  const LOCK_WAIT_MAX = 120;   // seconds to wait for lock
  const LOCK_POLL     = 2;     // seconds between lock checks
  const LOCK_STALE    = 1800;  // seconds after which a lock is considered stale

  // Debug/comment injection on failure
  const PUSH_DEBUG_TO_COMMENT = true; // write failure details into item's Comment
  const MAX_DEBUG_BYTES       = 12000;
  const REVEAL_ON_ERROR       = false;

  // ===== DEVONthink app =====
  const app = Application("DEVONthink 3");
  app.includeStandardAdditions = true;
  const sh = (cmd) => app.doShellScript(cmd);
  const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const SCRIPT_VERSION = "core-public-v2025-09-10";

  const __LV = { low: 1, medium: 2, high: 3 };
  const __cur = __LV[LOG_LEVEL] || 1;
  const elog = (s) => { try { app.logMessage(s); } catch (_) {} };
  const ilog = (s) => { if (__cur >= 2) { try { app.logMessage(s); } catch (_) {} } };
  const dlog = (s) => { if (__cur >= 3) { try { app.logMessage(s); } catch (_) {} } };

  // Guard: require API token
  if (!API_TOKEN) {
    app.displayNotification("Please set API_TOKEN in 2MD.public.core.js", { withTitle: "MinerU" });
    elog("MinerU(JS): missing API_TOKEN");
    return;
  }

  function pushDebug(rec, reason, workDir, filePaths = []) {
    try {
      let detail = `workdir=${workDir}`;
      if (PUSH_DEBUG_TO_COMMENT) {
        filePaths.forEach((f) => {
          if (!f) return;
          try {
            const exists = sh(`/bin/test -f ${quote(f)} && echo 1 || echo 0`);
            if (exists.trim() === "1") {
              const base = sh(`/usr/bin/basename ${quote(f)}`).trim();
              const head = sh(`/bin/dd if=${quote(f)} bs=1 count=${MAX_DEBUG_BYTES} 2>/dev/null || true`);
              detail += ` | ${base}: ${head}`;
            }
          } catch (_) {}
        });
      }
      try { rec.tags = rec.tags().concat(["mineru-failed"]); } catch (_) {}
      try {
        const prev = rec.comment();
        rec.comment = (prev ? prev + " | " : "") + `MinerU failed: ${reason} | ${detail}`;
      } catch (_) {}
      elog(`MinerU(JS) FAIL: ${reason}`);
    } catch (e) {
      elog(`MinerU(JS) pushDebug error: ${e}`);
    }
  }

  function jsonUnescape(s) {
    try {
      const out = sh(`/usr/bin/python3 -c 'import sys,json; s=sys.argv[1];\n` +
                     `try: print(json.loads(s))\n` +
                     `except Exception: print(s)\n' ${quote(s)}`);
      return out.replace(/[\n\r\t]+/g, " ");
    } catch (_) { return s; }
  }

  function delay(seconds) { sh(`/bin/sleep ${seconds}`); }

  function acquireLock() {
    let waited = 0;
    while (waited <= LOCK_WAIT_MAX) {
      const ok = sh(`/bin/mkdir ${quote(LOCK_PATH)} >/dev/null 2>&1 && echo OK || echo BUSY`).trim();
      if (ok === "OK") { sh(`/bin/date -u +%s > ${quote(LOCK_PATH + '/ts')}`); dlog(`lock acquired`); return true; }
      try {
        const now = Number(sh(`/bin/date -u +%s`).trim());
        const mt  = Number(sh(`/usr/bin/stat -f %m ${quote(LOCK_PATH)} 2>/dev/null || echo 0`).trim());
        if (mt && now - mt > LOCK_STALE) { sh(`/bin/rm -rf ${quote(LOCK_PATH)}`); dlog(`stale lock removed`); continue; }
      } catch (_) {}
      if (waited === 0) ilog(`MinerU(JS): waiting for lock...`);
      delay(LOCK_POLL); waited += LOCK_POLL;
    }
    throw new Error(`another instance is running (lock busy)`);
  }
  function releaseLock() { try { sh(`/bin/rm -rf ${quote(LOCK_PATH)}`); dlog(`lock released`); } catch (_) {} }

  try {
    acquireLock();
    ilog(`MinerU(JS): starting... version=${SCRIPT_VERSION}`);

    theRecords.forEach((rec) => {
      try {
        const recPath = rec.path();
        const recName = rec.name();
        dlog(`processing ${recName}`);

        // Supported types by extension
        try {
          const path = rec.path();
          const ext = String(path || recName).split('.').pop().toLowerCase();
          if (!ALLOWED_EXTS.includes(ext)) { ilog(`skipping unsupported: ${recName}`); return; }
        } catch (_) { ilog(`skipping (no path): ${recName}`); return; }

        // Work dir
        const workDir = sh(`/usr/bin/mktemp -d -t mineru_js_`).trim();
        const inputFile = `${workDir}/input.pdf`;
        const outputDir = `${workDir}/output`;

        // Copy to workdir
        try {
          sh(`/bin/cp ${quote(recPath)} ${quote(inputFile)}`);
          ilog(`copied to ${inputFile}`);
        } catch (cpErr) {
          // fallback to ditto
          try {
            sh(`/usr/bin/ditto ${quote(recPath)} ${quote(inputFile)}`);
          } catch (dittoErr) {
            try { pushDebug(rec, `copy failed: ${cpErr} | ${dittoErr}`, workDir, [recPath, inputFile]); } catch (_) {}
            throw new Error(`copy failed: ${cpErr}`);
          }
        }

        // Output dir
        try { sh(`/bin/mkdir -p ${quote(outputDir)}`); } catch (_) {}

        // 1) Apply upload URL (batch)
        const baseName = sh(`/usr/bin/basename ${quote(recPath)}`).trim();
        let dataId = ""; try { dataId = String(rec.uuid()); } catch (_) { dataId = baseName; }
        const req1 = { enable_formula: !!ENABLE_FORMULA, language: LANGUAGE_CODE, enable_table: !!ENABLE_TABLE,
                       files: [{ name: baseName, is_ocr: !!ENABLE_OCR, data_id: dataId }] };
        const resp1Path = `${workDir}/resp1.json`;
        const http1 = sh(`/usr/bin/curl -s -X POST ${quote(API_BASE + '/file-urls/batch')} ` +
                        `-H ${quote('Authorization: Bearer ' + API_TOKEN)} ` +
                        (USER_TOKEN ? `-H ${quote('token: ' + USER_TOKEN)} ` : "") +
                        `-H 'Content-Type: application/json' ` +
                        `--data-raw ${quote(JSON.stringify(req1))} ` +
                        `-w '%{http_code}' -o ${quote(resp1Path)}`).trim();
        const resp1 = sh(`/bin/cat ${quote(resp1Path)}`);
        if (__cur >= 2) ilog(`apply-upload http=${http1}`);
        if (http1 !== "200" && http1 !== "201") { try { pushDebug(rec, `HTTP ${http1} from /file-urls/batch`, workDir, [resp1Path]); } catch (_) {}
          throw new Error(`HTTP ${http1} at apply-upload`); }

        let uploadURLRaw = "", batchId = "", ossHeaders = [];
        try {
          const o = JSON.parse(resp1);
          batchId = o.batch_id || (o.data && o.data.batch_id) || "";
          const fileUrls = o.file_urls || (o.data && o.data.file_urls) || [];
          const hdrs = o.headers || (o.data && o.data.headers) || [];
          if (Array.isArray(hdrs)) ossHeaders = hdrs;
          if (Array.isArray(fileUrls) && fileUrls.length > 0) uploadURLRaw = fileUrls[0];
        } catch (_) {}
        if (!batchId || !uploadURLRaw) { try { pushDebug(rec, `Missing batch_id or file_urls`, workDir, [resp1Path]); } catch (_) {}
          throw new Error(`apply upload url failed`); }
        const uploadURLClean = jsonUnescape(uploadURLRaw);

        // 2) PUT to OSS with returned headers
        const upHeaders = `${workDir}/upload_headers.txt`;
        const upBody    = `${workDir}/upload_body.txt`;
        let hdrFlags = "";
        try { const parts = []; ossHeaders.forEach((h) => { const k = Object.keys(h)[0]; const v = h[k];
               if (k && typeof v !== 'undefined') parts.push(`-H ${quote(`${k}: ${v}`)}`); }); hdrFlags = parts.join(" "); } catch (_) {}
        const httpUp = sh(`/usr/bin/curl -s -X PUT ${hdrFlags} --data-binary @${quote(inputFile)} ` +
                          `${quote(uploadURLClean)} -D ${quote(upHeaders)} -o ${quote(upBody)} -w '%{http_code}'`).trim();
        if (httpUp !== "200" && httpUp !== "201") { try { pushDebug(rec, `HTTP ${httpUp} at upload (OSS)`, workDir, [resp1Path, upHeaders, upBody]); } catch (_) {}
          throw new Error(`upload failed: HTTP ${httpUp}`); }
        if (__cur >= 2) ilog(`uploaded`);

        // 3) Poll
        const pollURL = `${API_BASE}/extract-results/batch/${batchId}`;
        let pollCount = 0, resultUrl = "", lastLoggedState = "";
        const pRespPath = `${workDir}/poll_last.json`;
        while (pollCount < POLL_MAX && !resultUrl) {
          delay(POLL_SLEEP); pollCount++;
          sh(`/usr/bin/curl -s ${quote(pollURL)} -H ${quote('Authorization: Bearer ' + API_TOKEN)} ` +
             (USER_TOKEN ? `-H ${quote('token: ' + USER_TOKEN)} ` : "") + `-o ${quote(pRespPath)}`);
          const pResp = sh(`/bin/cat ${quote(pRespPath)}`);
          if (__cur >= 3) ilog(`state raw (${pollCount}): ${pResp}`);
          try {
            const st = JSON.parse(pResp);
            const arr = (st.data && st.data.extract_result) || [];
            if (Array.isArray(arr) && arr.length > 0) {
              const doneItem = arr.find(x => x && x.state === 'done');
              const failItem = arr.find(x => x && x.state === 'failed');
              const first = arr[0] || {};
              if (doneItem && doneItem.full_zip_url) {
                resultUrl = doneItem.full_zip_url;
              } else if (failItem) {
                try { pushDebug(rec, `MinerU returned failed: ${failItem.err_msg || ''}`, workDir, [resp1Path, pRespPath]); } catch (_) {}
                throw new Error(`parse failed (see poll_last.json)`);
              } else if (__cur === 2) {
                const curState = first.state || "unknown";
                if (curState !== lastLoggedState || (pollCount % LOG_POLL_EVERY) === 0) { ilog(`state=${curState} (${pollCount})`); lastLoggedState = curState; }
              }
            }
          } catch (_) {}
        }
        if (!resultUrl) { try { pushDebug(rec, `timeout or no result url`, workDir, [resp1Path, pRespPath]); } catch (_) {}
          throw new Error(`timeout or no result url (see poll_last.json)`); }

        // 4) Download & import
        const resultFile = `${workDir}/result.zip`;
        sh(`/usr/bin/curl -s -L -o ${quote(resultFile)} "${resultUrl}"`);
        sh(`cd ${quote(workDir)} && /usr/bin/unzip -q result.zip`);
        const mdFile = sh(`/usr/bin/find ${quote(workDir)} -name "*.md" -type f | /usr/bin/head -1`).trim();
        if (!mdFile) throw new Error("No markdown file found in result");
        ilog(`found markdown: ${mdFile}`);
        const mdRec = app.import(mdFile, { to: rec.parents()[0] });
        mdRec.name = recName.replace(/\.pdf$/i, ".md");
        mdRec.tags = rec.tags().concat(["mineru-converted"]);
        sh(`/bin/rm -rf ${quote(workDir)}`);
        ilog(`success -> ${mdRec.name()}`);

      } catch (err) {
        app.displayNotification(`MinerU failed: ${String(err)}`, { withTitle: "MinerU" });
        elog(`MinerU(JS) ERROR: ${String(err)}`);
        try { rec.tags = rec.tags().concat(["mineru-failed"]); } catch (_) {}
        try { const prev = rec.comment(); rec.comment = (prev ? prev + " | " : "") + `MinerU error: ${String(err)}`; } catch (_) {}
      }
    });

    ilog("MinerU(JS): all done");
  } catch (e) {
    app.displayNotification(`Fatal: ${String(e)}`, { withTitle: "MinerU" });
    elog(`MinerU(JS) FATAL: ${String(e)}`);
  } finally {
    releaseLock();
  }
}

// Allow using this core directly as Smart Rule entry point
function performSmartRule(theRecords) { return performsmartrule(theRecords); }
