/* ═══════════════════════════════════════════════════════════════
   Drug Library Optimization — Frontend Logic
   ═══════════════════════════════════════════════════════════════ */

// ─── CSRF Protection ───
// Automatically include the X-CSRFToken header on all mutating requests.
// The token is rendered server-side in a <meta name="csrf-token"> tag.
const _nativeFetch = window.fetch;
window.fetch = function(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        const csrfMeta = document.querySelector('meta[name="csrf-token"]');
        if (csrfMeta) {
            const token = csrfMeta.getAttribute('content');
            if (options.headers instanceof Headers) {
                if (!options.headers.has('X-CSRFToken')) {
                    options.headers.set('X-CSRFToken', token);
                }
            } else {
                options.headers = Object.assign({}, options.headers || {}, {
                    'X-CSRFToken': options.headers?.['X-CSRFToken'] || token
                });
            }
        }
    }
    return _nativeFetch.call(this, url, options);
};

// ─── Icons ───
// Markup for one decorative icon from the shared sprite (static/icons.svg).
function svgIcon(name) {
    return `<svg class="ui-icon" aria-hidden="true"><use href="/static/icons.svg?v=2#${name}"></use></svg>`;
}

// ─── State ───
let currentStep = 1;
let uploadMode = sessionStorage.getItem('uploadMode') || 'target'; // 'target' | 'affinity'
let uploadedChemblIds = [];
let uploadedMatchedCount = 0;
let uploadedFilesData = [];
let pendingTargetUploads = 0;
let pendingAffinityUploads = 0;
let pendingPriceUploads = 0;
let uploadedAffinityFilesData = [];
let uploadedAffinityData = null;
let uploadedPriceFilesData = [];
let affinityAggregate = null;
let priceAggregate = null;

try {
    const stored = sessionStorage.getItem('uploadedFilesData');
    if (stored) {
        uploadedFilesData = JSON.parse(stored);
    }
} catch (e) {
    console.error('Failed to restore uploaded files', e);
}

try {
    const storedAffFiles = sessionStorage.getItem('uploadedAffinityFilesData');
    if (storedAffFiles) {
        uploadedAffinityFilesData = JSON.parse(storedAffFiles);
    } else {
        const storedAff = sessionStorage.getItem('uploadedAffinityData');
        if (storedAff) {
            const oldData = JSON.parse(storedAff);
            if (oldData && oldData.name) {
                uploadedAffinityFilesData = [{
                    name: oldData.name,
                    data: oldData,
                    allCompounds: oldData.compounds || [],
                    allTargets: oldData.targets || [],
                    totalCompounds: oldData.num_compounds || 0,
                    totalTargets: oldData.num_targets || 0,
                    totalDatapoints: oldData.num_datapoints || 0
                }];
            }
        }
    }
} catch (e) {
    console.error('Failed to restore affinity data', e);
}

try {
    const storedPriceFiles = sessionStorage.getItem('uploadedPriceFilesData');
    if (storedPriceFiles) {
        uploadedPriceFilesData = JSON.parse(storedPriceFiles);
    } else {
        const storedPrice = sessionStorage.getItem('uploadedPriceData');
        if (storedPrice) {
            const oldData = JSON.parse(storedPrice);
            if (oldData && oldData.filename) {
                uploadedPriceFilesData = [{
                    name: oldData.filename,
                    data: oldData,
                    allCompounds: oldData.compounds || [],
                    totalUnique: oldData.num_prices || (oldData.compounds || []).length
                }];
            }
        }
    }
} catch (e) {
    console.error('Failed to restore price data', e);
}

function normalizeUploadState(stored) {
    if (!Array.isArray(stored)) return stored;
    const first = stored[0];
    const aggregate = first ? Object.fromEntries(
        ['allCompounds', 'allTargets', 'totalCompounds', 'totalTargets', 'totalDatapoints', 'totalUnique']
            .filter(key => key in first).map(key => [key, first[key]])
    ) : null;
    return {files: stored.map(({name, data}) => ({name, data})), aggregate};
}

const restoredAffinity = normalizeUploadState(uploadedAffinityFilesData);
uploadedAffinityFilesData = restoredAffinity.files;
affinityAggregate = restoredAffinity.aggregate;
const restoredPrices = normalizeUploadState(uploadedPriceFilesData);
uploadedPriceFilesData = restoredPrices.files;
priceAggregate = restoredPrices.aggregate;

function applyUploadResponse(kind, data) {
    const files = data.all_files.map(af => ({name: af.name, data: af}));
    if (kind === 'affinity') {
        uploadedAffinityFilesData = files;
        affinityAggregate = {
            allCompounds: data.compounds || [], allTargets: data.targets || [],
            compoundLabels: data.compound_labels || {},
            targetLabels: data.target_labels || {},
            totalCompounds: data.num_compounds, totalTargets: data.num_targets,
            totalDatapoints: data.num_datapoints,
        };
    } else {
        uploadedPriceFilesData = files;
        priceAggregate = {
            allCompounds: data.compounds || [], compoundLabels: data.compound_labels || {},
            totalUnique: data.num_prices,
        };
    }
}

// Leave headroom for multipart headers under Flask's 16 MiB body limit.
function* uploadBatches(files, maxBytes = 15 * 1024 * 1024, maxFiles = 20) {
    let batch = [], bytes = 0;
    for (const file of files) {
        if (file.size > maxBytes) throw new Error(`${file.name} exceeds the 15 MiB upload limit.`);
        if (batch.length && (batch.length >= maxFiles || bytes + file.size > maxBytes)) {
            yield batch;
            batch = []; bytes = 0;
        }
        batch.push(file); bytes += file.size;
    }
    if (batch.length) yield batch;
}

let pipelinePollTimer = null;
let optPollTimer = null;

// ─── DOM Elements ───
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// Restore state on page load
window.addEventListener('DOMContentLoaded', async () => {
    setupInfoTooltips();
    setupModeSwitcher();
    setupPriceUpload();
    setupOptSettings();
    setupExampleButtons();
    setupResultsLink();
    // Results and example links open finished work directly, even in a new browser.
    const viewResults = new URLSearchParams(window.location.search).get('view') === 'results';

    // Restore UI if we have saved files
    if (uploadMode === 'target') {
        if (uploadedFilesData.length > 0) {
            renderFiles();
        }
    } else {
        if (uploadedAffinityFilesData && uploadedAffinityFilesData.length > 0) {
            renderAffinityFiles();
        }
    }

    if (uploadedPriceFilesData && uploadedPriceFilesData.length > 0) {
        renderPriceFiles();
    }

    try {
        const pipeRes = await fetch('/api/pipeline-status');
        const pipeState = await pipeRes.json();

        const optRes = await fetch('/api/status');
        const optState = await optRes.json();

        const datasetRes = await fetch('/api/dataset-info');
        const datasetState = await datasetRes.json();

        if (optState.status === 'complete') {
            const savedStep = sessionStorage.getItem('currentStep');
            if (savedStep === '4' || viewResults) {
                goToStep(4);
                await loadResults();
            } else {
                goToStep(3);
                await loadDatasetInfo();
                const total = typeof optState.elapsed_seconds === 'number' ? optState.elapsed_seconds * 1000 : null;
                showOptCompleteBanner(optState.generation || '?', total);
                // Restore the optimization progress history chart
                if (optState.history && optState.history.length > 0) {
                    initHistoryChart();
                    updateHistoryChart(optState.history);
                }
            }
        } else if (optState.status === 'running') {
            goToStep(3);
            await loadDatasetInfo();
            runOptBtn.disabled = true;
            runOptBtn.style.display = 'none';
            $('#stopOptBtn').style.display = 'inline-flex';
            $('#stopOptBtn').disabled = false;
            optError.style.display = 'none';
            initHistoryChart();
            $('#optStatusIndicator').style.visibility = 'visible';
            $('#optStatusText').textContent = 'Optimizing...';
            startOptPolling(optState.max_gen);
        } else if (pipeState.status === 'complete' && datasetState.ready) {
            const savedStep = sessionStorage.getItem('currentStep');
            if (savedStep === '2') {
                goToStep(2);
                updatePipelineUI(pipeState);
            } else {
                goToStep(3);
                await loadDatasetInfo();
            }
        } else if (pipeState.status === 'running') {
            goToStep(2);
            startPipelinePolling();
        } else if (pipeState.status === 'error') {
            goToStep(2);
            updatePipelineUI(pipeState);
        }
        if (viewResults) history.replaceState(null, '', window.location.pathname);
    } catch (err) {
        console.error('Failed to restore backend state on load:', err);
    }
});

// ═══════════════════════════════════════════════════════════════
//  STEP NAVIGATION
// ═══════════════════════════════════════════════════════════════

function goToStep(step) {
    currentStep = step;
    sessionStorage.setItem('currentStep', step);

    if (step === 3) {
        restoreOptSettings();
    }

    // Update step sections
    $$('.step-section').forEach((s) => s.classList.remove('active'));
    $(`#step-${step}`).classList.add('active');

    // Update step indicator
    $$('.step-dot').forEach((dot) => {
        const dotStep = parseInt(dot.dataset.step);
        dot.classList.remove('active', 'completed');
        if (dotStep === step) dot.setAttribute('aria-current', 'step');
        else dot.removeAttribute('aria-current');
        if (dotStep === step) dot.classList.add('active');
        else if (dotStep < step) dot.classList.add('completed');
    });

    // Update connecting lines
    for (let i = 1; i <= 3; i++) {
        const line = $(`#line-${i}-${i + 1}`);
        if (line) {
            line.classList.toggle('completed', i < step);
        }
    }

    // Trigger chart resize in case containers were previously hidden
    requestAnimationFrame(() => {
        ['historyChart', 'paretoChart', 'heatmapChart', 'distributionChart'].forEach((id) => {
            const el = document.getElementById(id);
            if (el && el.data) {
                Plotly.Plots.resize(el);
            }
        });
    });

    // Scroll to top so the new step is visible from the beginning
    window.scrollTo(0, 0);
}

// ═══════════════════════════════════════════════════════════════
//  STEP 1: FILE UPLOAD & MODE SWITCHING
// ═══════════════════════════════════════════════════════════════

const dropZone = $('#dropZone');
const fileInput = $('#fileInput');
const fileInfo = $('#fileInfo');
const validationSummary = $('#validationSummary');
const affinitySummary = $('#affinitySummary');
const buildMatrixBtn = $('#buildMatrixBtn');
const uploadError = $('#uploadError');
const thresholdControl = $('#thresholdControl');
const selectivityThreshold = $('#selectivityThreshold');
const thresholdValue = $('#thresholdValue');
const removeAllBtnContainer = $('#removeAllBtnContainer');
const removeAllBtn = $('#removeAllBtn');
const removeAllConfirm = $('#removeAllConfirm');
const removeAllYesBtn = $('#removeAllYesBtn');
const removeAllNoBtn = $('#removeAllNoBtn');

// Mode buttons
const modeTargetBtn = $('#modeTargetBtn');
const modeAffinityBtn = $('#modeAffinityBtn');
const step1Title = $('#step1Title');
const dropZoneText = $('#dropZoneText');
const dropZoneHint = $('#dropZoneHint');
const targetSearchStatus = $('#targetSearchStatus');
const affinityProcessingStatus = $('#affinityProcessingStatus');
const exampleDownloadBtn = $('#exampleDownloadBtn');
const exampleDownloadText = $('#exampleDownloadText');
const exampleLoadText = $('#exampleLoadText');

function setupModeSwitcher() {
    if (!modeTargetBtn || !modeAffinityBtn) return;

    function applyMode(mode) {
        modeTargetBtn.setAttribute('aria-pressed', String(mode === 'target'));
        modeAffinityBtn.setAttribute('aria-pressed', String(mode === 'affinity'));
        uploadMode = mode;
        sessionStorage.setItem('uploadMode', mode);
        updateTargetSearchStatus();
        updateAffinityProcessingStatus();

        if (mode === 'target') {
            modeTargetBtn.classList.add('active');
            modeAffinityBtn.classList.remove('active');
            if (step1Title) step1Title.innerHTML = '<span class="icon"><svg class="ui-icon" aria-hidden="true"><use href="/static/icons.svg?v=2#folder"></use></svg></span> Upload Target List';
            if (dropZoneText) dropZoneText.textContent = 'Drag & drop your target files here, or click to browse';
            if (dropZoneHint) dropZoneHint.textContent = 'CSV or Excel (.xlsx) with a "Target" column · Accepts target names, ChEMBL IDs, Gene Symbols, or UniProt Accessions';
            if (exampleDownloadBtn) exampleDownloadBtn.href = '/static/example_targets.xlsx';
            if (exampleDownloadText) exampleDownloadText.textContent = 'Download Example Targets';
            if (exampleLoadText) exampleLoadText.textContent = EXAMPLE_FILES.target.label;
            if (affinitySummary) affinitySummary.style.display = 'none';
            renderFiles();
        } else {
            modeAffinityBtn.classList.add('active');
            modeTargetBtn.classList.remove('active');
            if (step1Title) step1Title.innerHTML = '<span class="icon"><svg class="ui-icon" aria-hidden="true"><use href="/static/icons.svg?v=2#folder"></use></svg></span> Upload Predefined Affinity Data';
            if (dropZoneText) dropZoneText.textContent = 'Drag & drop your custom affinity data files here, or click to browse';
            if (dropZoneHint) dropZoneHint.textContent = 'CSV or Excel (.xlsx) with "Compound", "Target", and "Affinity" (pKd, higher value means better affinity) columns · Accepts compound names, ChEMBL IDs, SMILES Strings, and InChIKeys for compound IDs & target names, ChEMBL IDs, Gene Symbols and UniProt Accessions for target IDs';
            if (exampleDownloadBtn) exampleDownloadBtn.href = '/static/example_affinity.xlsx';
            if (exampleDownloadText) exampleDownloadText.textContent = 'Download Example Affinity Data';
            if (exampleLoadText) exampleLoadText.textContent = EXAMPLE_FILES.affinity.label;
            if (validationSummary) validationSummary.style.display = 'none';
            if (uploadedAffinityFilesData && uploadedAffinityFilesData.length > 0) {
                renderAffinityFiles();
            } else {
                if (fileInfo) fileInfo.style.display = 'none';
                if (removeAllBtnContainer) removeAllBtnContainer.style.display = 'none';
                if (affinitySummary) affinitySummary.style.display = 'none';
                if (thresholdControl) thresholdControl.style.display = 'none';
                if (buildMatrixBtn) buildMatrixBtn.disabled = true;
            }
        }
    }

    modeTargetBtn.addEventListener('click', () => {
        if (uploadMode !== 'target') {
            resetOptSettingsToDefault();
        }
        applyMode('target');
    });
    modeAffinityBtn.addEventListener('click', () => {
        if (uploadMode !== 'affinity') {
            resetOptSettingsToDefault();
        }
        applyMode('affinity');
    });

    // Apply saved mode
    applyMode(uploadMode);
}

// ─── Example Data & Results Link ───
const EXAMPLE_FILES = {
    target: {url: '/static/example_targets.xlsx', name: 'example_targets.xlsx', label: 'Load Example Targets'},
    affinity: {url: '/static/example_affinity.xlsx', name: 'example_affinity.xlsx', label: 'Load Example Affinity Data'},
    prices: {url: '/static/example_prices.xlsx', name: 'example_prices.xlsx'},
};
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Example files go through the same upload path as a user's own files.
async function loadExampleFile(example, handler, button) {
    if (button) button.disabled = true;
    try {
        const res = await fetch(example.url);
        if (!res.ok) throw new Error('Could not load the example file. Please try again.');
        const blob = await res.blob();
        await handler([new File([blob], example.name, {type: XLSX_MIME})]);
    } catch (err) {
        showError(uploadError, err.message);
    } finally {
        if (button) button.disabled = false;
    }
}

function setupExampleButtons() {
    const loadBtn = $('#exampleLoadBtn');
    if (loadBtn) {
        loadBtn.addEventListener('click', () => loadExampleFile(EXAMPLE_FILES[uploadMode], handleFileUpload, loadBtn));
    }
    const priceBtn = $('#priceExampleLoadBtn');
    if (priceBtn) {
        priceBtn.addEventListener('click', () => loadExampleFile(EXAMPLE_FILES.prices, handlePriceFileUpload, priceBtn));
    }
}

function setupResultsLink() {
    const input = $('#resultsLinkInput');
    const copyBtn = $('#resultsLinkCopyBtn');
    if (input && copyBtn) {
        copyBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(input.value);
            } catch {
                input.select();
                document.execCommand('copy');
            }
            copyBtn.textContent = 'Copied';
            setTimeout(() => { copyBtn.textContent = 'Copy link'; }, 2000);
        });
    }
    const notice = $('#expiredLinkNotice');
    const params = new URLSearchParams(window.location.search);
    if (notice && params.get('link') === 'expired') {
        notice.style.display = 'block';
        // Report the expired link once: reloading the new session must not repeat it.
        params.delete('link');
        const query = params.toString();
        history.replaceState(null, '', window.location.pathname + (query ? `?${query}` : ''));
    }
}

// Custom Price Upload Handling
function setupPriceUpload() {
    const priceDropZone = $('#priceDropZone');
    const priceFileInput = $('#priceFileInput');
    const priceRemoveAllBtn = $('#priceRemoveAllBtn');
    const priceRemoveAllConfirm = $('#priceRemoveAllConfirm');
    const priceRemoveAllYesBtn = $('#priceRemoveAllYesBtn');
    const priceRemoveAllNoBtn = $('#priceRemoveAllNoBtn');

    if (!priceDropZone || !priceFileInput) return;

    ['dragenter', 'dragover'].forEach(eventName => {
        priceDropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            priceDropZone.classList.add('drag-over');
        });
        priceFileInput.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            priceDropZone.classList.add('drag-over');
        });
    });

    ['dragleave', 'dragend'].forEach(eventName => {
        priceDropZone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            priceDropZone.classList.remove('drag-over');
        });
        priceFileInput.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            priceDropZone.classList.remove('drag-over');
        });
    });

    priceDropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        priceDropZone.classList.remove('drag-over');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            handlePriceFileUpload(Array.from(e.dataTransfer.files));
        }
    });

    priceFileInput.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        priceDropZone.classList.remove('drag-over');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            handlePriceFileUpload(Array.from(e.dataTransfer.files));
        }
    });

    priceFileInput.addEventListener('click', (e) => {
        e.target.value = '';
    });

    priceFileInput.addEventListener('change', () => {
        if (priceFileInput.files && priceFileInput.files.length) {
            handlePriceFileUpload(Array.from(priceFileInput.files));
        }
    });

    if (priceRemoveAllBtn && priceRemoveAllConfirm && priceRemoveAllYesBtn && priceRemoveAllNoBtn) {
        priceRemoveAllBtn.addEventListener('click', () => {
            priceRemoveAllBtn.style.display = 'none';
            priceRemoveAllConfirm.style.display = 'flex';
        });

        priceRemoveAllYesBtn.addEventListener('click', async () => {
            const progress = showRemoveAllProgress(priceRemoveAllConfirm, 'Removing price data...');
            try {
                await fetch('/api/clear-prices', { method: 'POST' });
            } catch (err) { }
            progress.remove();
            announceStatus('Price data removed.');
            uploadedPriceFilesData = [];
            sessionStorage.removeItem('uploadedPriceFilesData');
            resetOptSettingsToDefault();
            renderPriceFiles();
        });

        priceRemoveAllNoBtn.addEventListener('click', () => {
            priceRemoveAllConfirm.style.display = 'none';
            priceRemoveAllBtn.style.display = 'inline-block';
        });
    }
}

async function parseJsonResponse(res) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        return await res.json();
    }
    const text = await res.text();
    if (!res.ok) {
        if (res.status === 404) {
            throw new Error('This page is out of date. Refresh it and try again.');
        }
        throw new Error(`The server could not complete the request (${res.status}). Please try again.`);
    }
    return {};
}

async function uploadFileBatches(files, endpoint, accept) {
    let changed = false;
    try {
        for (const batch of uploadBatches(Array.from(files))) {
            const formData = new FormData();
            batch.forEach(file => formData.append('files[]', file));
            const res = await fetch(endpoint, {method: 'POST', body: formData});
            const data = await parseJsonResponse(res);
            if (!res.ok) throw new Error(data.error || 'Upload failed');
            accept(data);
            changed = true;
        }
    } catch (err) {
        showError(uploadError, err.message);
    }
    return changed;
}

function updatePriceProcessingStatus() {
    const priceProcessingStatus = $('#priceProcessingStatus');
    if (priceProcessingStatus) priceProcessingStatus.style.display = pendingPriceUploads > 0 ? 'block' : 'none';
}

async function handlePriceFileUpload(files) {
    const fileList = files instanceof File ? [files] : files;
    if (fileList.length > 0) {
        pendingPriceUploads++;
        updatePriceProcessingStatus();
    }
    try {
        await uploadFileBatches(fileList, '/api/upload-prices', data => applyUploadResponse('price', data));
        resetOptSettingsToDefault();
        renderPriceFiles();
    } finally {
        if (fileList.length > 0) pendingPriceUploads--;
        updatePriceProcessingStatus();
    }
}

function renderPriceFiles() {
    const priceFileInfo = $('#priceFileInfo');
    const priceRemoveAllBtnContainer = $('#priceRemoveAllBtnContainer');
    const priceRemoveAllBtn = $('#priceRemoveAllBtn');
    const priceRemoveAllConfirm = $('#priceRemoveAllConfirm');
    const priceValidationSummary = $('#priceValidationSummary');
    const priceMatchedCount = $('#priceMatchedCount');
    const priceCompoundList = $('#priceCompoundList');
    const priceFileInput = $('#priceFileInput');

    if (!priceFileInfo) return;

    priceFileInfo.innerHTML = '';

    if (!uploadedPriceFilesData || uploadedPriceFilesData.length === 0) {
        priceFileInfo.style.display = 'none';
        if (priceRemoveAllBtnContainer) priceRemoveAllBtnContainer.style.display = 'none';
        if (priceValidationSummary) priceValidationSummary.style.display = 'none';
        if (priceFileInput) priceFileInput.value = '';
        sessionStorage.removeItem('uploadedPriceFilesData');
        return;
    }

    sessionStorage.setItem('uploadedPriceFilesData', JSON.stringify({files: uploadedPriceFilesData, aggregate: priceAggregate}));

    // Keep the collapsible price section open whenever price data is loaded.
    const priceUploadCard = $('#priceUploadCard');
    if (priceUploadCard) priceUploadCard.open = true;

    priceFileInfo.style.display = 'flex';
    if (priceRemoveAllBtnContainer) {
        priceRemoveAllBtnContainer.style.display = 'block';
        if (priceRemoveAllBtn) priceRemoveAllBtn.style.display = 'inline-block';
        if (priceRemoveAllConfirm) priceRemoveAllConfirm.style.display = 'none';
    }

    uploadedPriceFilesData.forEach(fileData => {
        const box = document.createElement('div');
        box.className = 'file-selected';
        box.style.marginTop = '0';
        box.style.display = 'flex';
        box.style.justifyContent = 'space-between';
        box.style.alignItems = 'center';

        const leftSide = document.createElement('div');
        leftSide.style.display = 'flex';
        leftSide.style.alignItems = 'center';
        leftSide.style.gap = '0.75rem';

        const iconSpan = document.createElement('span');
        iconSpan.innerHTML = svgIcon('paperclip');
        const textSpan = document.createElement('span');
        textSpan.textContent = fileData.name;

        leftSide.appendChild(iconSpan);
        leftSide.appendChild(textSpan);

        const rightSide = document.createElement('div');
        const deleteBtn = document.createElement('span');
        deleteBtn.innerHTML = svgIcon('x');
        deleteBtn.style.cursor = 'pointer';
        deleteBtn.style.color = '#ff4a4a';
        deleteBtn.title = `Remove ${fileData.name}`;

        deleteBtn.onclick = () => {
            box.innerHTML = '';

            const msg = document.createElement('span');
            msg.textContent = `Are you sure you want to delete ${fileData.name}?`;
            msg.style.color = '#ff4a4a';
            msg.style.fontSize = '0.9rem';

            const btnContainer = document.createElement('div');
            btnContainer.style.display = 'flex';
            btnContainer.style.gap = '8px';

            const yesBtn = document.createElement('button');
            yesBtn.className = 'btn btn-primary';
            yesBtn.style.padding = '0.25rem 0.75rem';
            yesBtn.style.fontSize = '0.85rem';
            yesBtn.style.minWidth = '50px';
            yesBtn.textContent = 'Yes';
            yesBtn.onclick = async () => {
                showRemovingState(box, 'Removing price data...');
                try {
                    const res = await fetch('/api/remove-price-file', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ filename: fileData.name })
                    });
                    const resData = await parseJsonResponse(res);
                    if (res.ok && Array.isArray(resData.all_files)) {
                        applyUploadResponse('price', resData);
                        announceStatus('File removed.');
                    } else {
                        showError(uploadError, 'Could not remove the file. Please try again.');
                    }
                } catch (e) {
                    showError(uploadError, 'Could not remove the file. Please try again.');
                }
                renderPriceFiles();
            };

            const noBtn = document.createElement('button');
            noBtn.className = 'btn btn-secondary';
            noBtn.style.padding = '0.25rem 0.75rem';
            noBtn.style.fontSize = '0.85rem';
            noBtn.style.minWidth = '50px';
            noBtn.textContent = 'No';
            noBtn.onclick = () => renderPriceFiles();

            btnContainer.appendChild(yesBtn);
            btnContainer.appendChild(noBtn);

            box.appendChild(msg);
            box.appendChild(btnContainer);
        };

        rightSide.appendChild(deleteBtn);
        box.appendChild(leftSide);
        box.appendChild(rightSide);
        priceFileInfo.appendChild(box);
    });

    // Compute unique compounds across all files
    let allCompounds = [];
    let totalUnique = 0;
    if (uploadedPriceFilesData.length > 0 && priceAggregate && priceAggregate.allCompounds && priceAggregate.allCompounds.length > 0) {
        allCompounds = priceAggregate.allCompounds;
        totalUnique = priceAggregate.totalUnique || allCompounds.length;
    } else {
        uploadedPriceFilesData.forEach(f => {
            if (f.data && Array.isArray(f.data.compounds)) {
                allCompounds.push(...f.data.compounds);
            }
        });
        allCompounds = [...new Set(allCompounds)];
        totalUnique = allCompounds.length;
    }

    if (priceValidationSummary) {
        priceValidationSummary.style.display = 'block';
        if (priceMatchedCount) {
            priceMatchedCount.textContent = `${totalUnique} unique prices loaded`;
        }

        if (priceCompoundList) {
            priceCompoundList.innerHTML = '';
            allCompounds.forEach(c => {
                const item = document.createElement('div');
                item.className = 'target-list-item';

                const textSpan = document.createElement('span');
                textSpan.textContent = priceAggregate?.compoundLabels?.[c] || c;

                const delBtn = document.createElement('span');
                delBtn.innerHTML = svgIcon('x');
                delBtn.className = 'target-list-delete';
                delBtn.title = 'Remove compound';
                delBtn.onclick = () => {
                    item.innerHTML = '';

                    const compoundName = c.split(' ->')[0];
                    const msg = document.createElement('span');
                    msg.textContent = `Are you sure you want to remove the price for compound ${compoundName}?`;
                    msg.style.color = '#ff4a4a';

                    const btnContainer = document.createElement('div');
                    btnContainer.style.display = 'flex';
                    btnContainer.style.gap = '8px';

                    const yesBtn = document.createElement('button');
                    yesBtn.className = 'btn btn-primary';
                    yesBtn.style.padding = '0.15rem 0.5rem';
                    yesBtn.style.fontSize = '0.75rem';
                    yesBtn.style.minWidth = '40px';
                    yesBtn.textContent = 'Yes';
                    yesBtn.onclick = async () => {
                        showRemovingState(item, 'Removing compound...');
                        let removed = false;
                        try {
                            const res = await fetch('/api/remove-price-compound', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ compound: c })
                            });
                            const resData = await parseJsonResponse(res);
                            if (res.ok) {
                                removed = true;
                                if (Array.isArray(resData.all_files)) {
                                    applyUploadResponse('price', resData);
                                }
                                if (resData.num_prices === 0 || !resData.compounds || resData.compounds.length === 0) {
                                    uploadedPriceFilesData = [];
                                    sessionStorage.removeItem('uploadedPriceFilesData');
                                }
                            }
                        } catch (e) { }
                        announceStatus(removed ? 'Compound removed.' : 'Could not remove the compound.');
                        renderPriceFiles();
                    };

                    const noBtn = document.createElement('button');
                    noBtn.className = 'btn btn-secondary';
                    noBtn.style.padding = '0.15rem 0.5rem';
                    noBtn.style.fontSize = '0.75rem';
                    noBtn.style.minWidth = '40px';
                    noBtn.textContent = 'No';
                    noBtn.onclick = () => renderPriceFiles();

                    btnContainer.appendChild(yesBtn);
                    btnContainer.appendChild(noBtn);

                    item.appendChild(msg);
                    item.appendChild(btnContainer);
                };

                item.appendChild(textSpan);
                item.appendChild(delBtn);
                priceCompoundList.appendChild(item);
            });
        }
    }
}

// Remove All buttons
removeAllBtn.addEventListener('click', () => {
    removeAllBtn.style.display = 'none';
    removeAllConfirm.style.display = 'flex';
});

removeAllYesBtn.addEventListener('click', async () => {
    if (uploadMode === 'target') {
        uploadedFilesData = [];
        resetOptSettingsToDefault();
        renderFiles();
    } else {
        const progress = showRemoveAllProgress(removeAllConfirm, 'Removing affinity data...');
        try {
            await fetch('/api/clear-affinity', { method: 'POST' });
        } catch (e) { }
        progress.remove();
        announceStatus('Affinity data removed.');
        uploadedAffinityFilesData = [];
        sessionStorage.removeItem('uploadedAffinityFilesData');
        sessionStorage.removeItem('uploadedAffinityData');
        resetOptSettingsToDefault();
        renderAffinityFiles();
    }
    removeAllConfirm.style.display = 'none';
    removeAllBtn.style.display = 'inline-block';
});

removeAllNoBtn.addEventListener('click', () => {
    removeAllConfirm.style.display = 'none';
    removeAllBtn.style.display = 'inline-block';
});

// Drag & drop visual for main drop zone
dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
});

dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
});

dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length) {
        fileInput.files = e.dataTransfer.files;
        handleFileUpload(Array.from(e.dataTransfer.files));
    }
});

fileInput.addEventListener('click', function (e) {
    e.target.value = '';
});

fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
        handleFileUpload(Array.from(fileInput.files));
    }
});

// Threshold slider
selectivityThreshold.addEventListener('input', () => {
    thresholdValue.value = parseFloat(selectivityThreshold.value).toFixed(1);
});

thresholdValue.addEventListener('input', () => {
    let val = parseFloat(thresholdValue.value);
    if (!isNaN(val)) {
        selectivityThreshold.value = val;
    }
});

thresholdValue.addEventListener('change', () => {
    let val = parseFloat(thresholdValue.value);
    if (!isNaN(val)) {
        val = Math.max(0, Math.min(2, val));
        thresholdValue.value = val.toFixed(1);
        selectivityThreshold.value = val.toFixed(1);
    }
});

function updateTargetSearchStatus() {
    targetSearchStatus.style.display = uploadMode === 'target' && pendingTargetUploads > 0 ? 'block' : 'none';
}

function updateAffinityProcessingStatus() {
    affinityProcessingStatus.style.display = uploadMode === 'affinity' && pendingAffinityUploads > 0 ? 'block' : 'none';
}

async function handleFileUpload(files) {
    uploadError.style.display = 'none';
    const fileList = files instanceof File ? [files] : Array.from(files);
    if (uploadMode === 'affinity') {
        if (fileList.length > 0) {
            pendingAffinityUploads++;
            updateAffinityProcessingStatus();
        }
        try {
            await uploadFileBatches(fileList, '/api/upload-affinity', data => applyUploadResponse('affinity', data));
            resetOptSettingsToDefault();
            renderAffinityFiles();
        } finally {
            if (fileList.length > 0) pendingAffinityUploads--;
            updateAffinityProcessingStatus();
        }
        return;
    }
    validationSummary.style.display = 'none';
    buildMatrixBtn.disabled = true;
    thresholdControl.style.display = 'none';
    const pending = fileList.filter(f => !uploadedFilesData.some(d => d.name === f.name));
    if (pending.length > 0) {
        pendingTargetUploads++;
        updateTargetSearchStatus();
    }
    try {
        await uploadFileBatches(pending, '/api/upload-targets', data => {
            for (const file of data.uploaded_files) {
                uploadedFilesData.push({name: file.name, data: file});
            }
        });
        resetOptSettingsToDefault();
        renderFiles();
    } finally {
        if (pending.length > 0) pendingTargetUploads--;
        updateTargetSearchStatus();
    }
}

function renderFiles() {
    fileInfo.innerHTML = '';

    // Recompute total cumulative targets
    let allMatched = [];
    let allUnmatched = [];

    uploadedFilesData.forEach((fileData) => {
        const d = fileData.data || {};
        allMatched.push(...(d.matched || []));
        allUnmatched.push(...(d.unmatched || []));

        // Render box
        const box = document.createElement('div');
        box.className = 'file-selected';
        box.style.marginTop = '0';
        box.style.display = 'flex';
        box.style.justifyContent = 'space-between';
        box.style.alignItems = 'center';

        const leftSide = document.createElement('div');
        leftSide.style.display = 'flex';
        leftSide.style.alignItems = 'center';
        leftSide.style.gap = '0.75rem';

        const iconSpan = document.createElement('span');
        iconSpan.innerHTML = svgIcon('paperclip');
        const textSpan = document.createElement('span');
        textSpan.textContent = fileData.name;

        leftSide.appendChild(iconSpan);
        leftSide.appendChild(textSpan);

        const rightSide = document.createElement('div');
        const deleteBtn = document.createElement('span');
        deleteBtn.innerHTML = svgIcon('x');
        deleteBtn.style.cursor = 'pointer';
        deleteBtn.style.color = '#ff4a4a';
        deleteBtn.onclick = () => {
            box.innerHTML = '';

            const msg = document.createElement('span');
            msg.textContent = `Are you sure you want to delete ${fileData.name}?`;
            msg.style.color = '#ff4a4a';
            msg.style.fontSize = '0.9rem';

            const btnContainer = document.createElement('div');
            btnContainer.style.display = 'flex';
            btnContainer.style.gap = '8px';

            const yesBtn = document.createElement('button');
            yesBtn.className = 'btn btn-primary';
            yesBtn.style.padding = '0.25rem 0.75rem';
            yesBtn.style.fontSize = '0.85rem';
            yesBtn.style.minWidth = '50px';
            yesBtn.textContent = 'Yes';
            yesBtn.onclick = () => {
                uploadedFilesData = uploadedFilesData.filter((d) => d.name !== fileData.name);
                resetOptSettingsToDefault();
                renderFiles();
            };

            const noBtn = document.createElement('button');
            noBtn.className = 'btn btn-secondary';
            noBtn.style.padding = '0.25rem 0.75rem';
            noBtn.style.fontSize = '0.85rem';
            noBtn.style.minWidth = '50px';
            noBtn.textContent = 'No';
            noBtn.onclick = () => renderFiles();

            btnContainer.appendChild(yesBtn);
            btnContainer.appendChild(noBtn);

            box.appendChild(msg);
            box.appendChild(btnContainer);
        };
        rightSide.appendChild(deleteBtn);

        box.appendChild(leftSide);
        box.appendChild(rightSide);
        fileInfo.appendChild(box);
    });

    if (uploadedFilesData.length > 0) {
        fileInfo.style.display = 'flex';
        removeAllBtnContainer.style.display = 'block';
        removeAllBtn.style.display = 'inline-block';
        removeAllConfirm.style.display = 'none';
    } else {
        fileInfo.style.display = 'none';
        removeAllBtnContainer.style.display = 'none';
        validationSummary.style.display = 'none';
        buildMatrixBtn.disabled = true;
        thresholdControl.style.display = 'none';
        uploadedChemblIds = [];
        uploadedMatchedCount = 0;
        sessionStorage.removeItem('uploadedFilesData');
        return; // Nothing more to do
    }

    // Save to session storage
    sessionStorage.setItem('uploadedFilesData', JSON.stringify(uploadedFilesData));

    const uniqueMatched = [...new Set(allMatched)];
    const uniqueUnmatched = [...new Set(allUnmatched)];

    let currentChemblIds = [];
    uploadedFilesData.forEach((fileData) => {
        const d = fileData.data || {};
        const map = d.chembl_map || {};
        (d.matched || []).forEach((matchStr) => {
            if (map[matchStr]) {
                currentChemblIds.push(map[matchStr]);
            } else {
                const match = matchStr.match(/->\s*([^\s(]+)/);
                if (match && match[1] && match[1].toUpperCase().startsWith('CHEMBL')) {
                    currentChemblIds.push(match[1]);
                }
            }
        });
        if (currentChemblIds.length === 0 && Array.isArray(d.chembl_ids)) {
            currentChemblIds.push(...d.chembl_ids);
        }
    });
    uploadedChemblIds = [...new Set(currentChemblIds)];
    uploadedMatchedCount = uniqueMatched.length;

    // Show validation summary
    validationSummary.style.display = 'block';

    // Matched
    const matchedCountEl = $('#matchedCount');
    if (matchedCountEl) matchedCountEl.textContent = `${uniqueMatched.length} targets matched in ChEMBL`;

    const matchedListEl = $('#matchedList');
    if (matchedListEl) {
        matchedListEl.innerHTML = '';
        uniqueMatched.forEach((matchStr) => {
            const item = document.createElement('div');
            item.className = 'target-list-item';

            const textSpan = document.createElement('span');
            textSpan.textContent = matchStr;

            const delBtn = document.createElement('span');
            delBtn.innerHTML = svgIcon('x');
            delBtn.className = 'target-list-delete';
            delBtn.title = 'Remove target';
            delBtn.onclick = () => {
                item.innerHTML = '';

                const targetName = matchStr.split(' ->')[0];
                const msg = document.createElement('span');
                msg.textContent = `Are you sure you want to remove the target ${targetName}?`;
                msg.style.color = '#ff4a4a';

                const btnContainer = document.createElement('div');
                btnContainer.style.display = 'flex';
                btnContainer.style.gap = '8px';

                const yesBtn = document.createElement('button');
                yesBtn.className = 'btn btn-primary';
                yesBtn.style.padding = '0.15rem 0.5rem';
                yesBtn.style.fontSize = '0.75rem';
                yesBtn.style.minWidth = '40px';
                yesBtn.textContent = 'Yes';
                yesBtn.onclick = () => {
                    uploadedFilesData.forEach((fileData) => {
                        if (fileData.data && fileData.data.matched) {
                            fileData.data.matched = fileData.data.matched.filter((m) => m !== matchStr);
                        }
                    });
                    resetOptSettingsToDefault();
                    renderFiles();
                };

                const noBtn = document.createElement('button');
                noBtn.className = 'btn btn-secondary';
                noBtn.style.padding = '0.15rem 0.5rem';
                noBtn.style.fontSize = '0.75rem';
                noBtn.style.minWidth = '40px';
                noBtn.textContent = 'No';
                noBtn.onclick = () => renderFiles();

                btnContainer.appendChild(yesBtn);
                btnContainer.appendChild(noBtn);

                item.appendChild(msg);
                item.appendChild(btnContainer);
            };

            item.appendChild(textSpan);
            item.appendChild(delBtn);
            matchedListEl.appendChild(item);
        });
    }

    // Unmatched
    const unmatchedRow = $('#unmatchedRow');
    const unmatchedList = $('#unmatchedList');
    const unmatchedCount = $('#unmatchedCount');
    if (uniqueUnmatched.length > 0) {
        if (unmatchedRow) unmatchedRow.style.display = 'flex';
        if (unmatchedList) {
            unmatchedList.style.display = 'block';
            unmatchedList.innerHTML = '';
            uniqueUnmatched.forEach((targetName) => {
                const item = document.createElement('div');
                item.className = 'target-list-item';
                const textSpan = document.createElement('span');
                textSpan.textContent = targetName;
                item.appendChild(textSpan);
                unmatchedList.appendChild(item);
            });
        }
        if (unmatchedCount) unmatchedCount.textContent = `${uniqueUnmatched.length} targets not found`;
    } else {
        if (unmatchedRow) unmatchedRow.style.display = 'none';
        if (unmatchedList) unmatchedList.style.display = 'none';
    }

    if (uniqueMatched.length > 0) {
        buildMatrixBtn.disabled = false;
        thresholdControl.style.display = 'block';
    } else {
        buildMatrixBtn.disabled = true;
        thresholdControl.style.display = 'none';
    }
}

function renderAffinityFiles() {
    if (!uploadedAffinityFilesData || uploadedAffinityFilesData.length === 0) {
        if (affinitySummary) affinitySummary.style.display = 'none';
        if (fileInfo) {
            fileInfo.style.display = 'none';
            fileInfo.innerHTML = '';
        }
        if (removeAllBtnContainer) removeAllBtnContainer.style.display = 'none';
        if (thresholdControl) thresholdControl.style.display = 'none';
        if (buildMatrixBtn) buildMatrixBtn.disabled = true;
        if (fileInput) fileInput.value = '';
        sessionStorage.removeItem('uploadedAffinityFilesData');
        return;
    }

    sessionStorage.setItem('uploadedAffinityFilesData', JSON.stringify({files: uploadedAffinityFilesData, aggregate: affinityAggregate}));

    fileInfo.innerHTML = '';
    fileInfo.style.display = 'flex';
    if (removeAllBtnContainer) {
        removeAllBtnContainer.style.display = 'block';
        if (removeAllBtn) removeAllBtn.style.display = 'inline-block';
        if (removeAllConfirm) removeAllConfirm.style.display = 'none';
    }

    // Render individual file cards
    uploadedAffinityFilesData.forEach(fileData => {
        const box = document.createElement('div');
        box.className = 'file-selected';
        box.style.marginTop = '0';
        box.style.display = 'flex';
        box.style.justifyContent = 'space-between';
        box.style.alignItems = 'center';

        const leftSide = document.createElement('div');
        leftSide.style.display = 'flex';
        leftSide.style.alignItems = 'center';
        leftSide.style.gap = '0.75rem';

        const iconSpan = document.createElement('span');
        iconSpan.innerHTML = svgIcon('paperclip');
        const textSpan = document.createElement('span');
        textSpan.textContent = fileData.name;

        leftSide.appendChild(iconSpan);
        leftSide.appendChild(textSpan);

        const rightSide = document.createElement('div');
        const deleteBtn = document.createElement('span');
        deleteBtn.innerHTML = svgIcon('x');
        deleteBtn.style.cursor = 'pointer';
        deleteBtn.style.color = '#ff4a4a';
        deleteBtn.title = `Remove ${fileData.name}`;

        deleteBtn.onclick = () => {
            box.innerHTML = '';

            const msg = document.createElement('span');
            msg.textContent = `Are you sure you want to delete ${fileData.name}?`;
            msg.style.color = '#ff4a4a';
            msg.style.fontSize = '0.9rem';

            const btnContainer = document.createElement('div');
            btnContainer.style.display = 'flex';
            btnContainer.style.gap = '8px';

            const yesBtn = document.createElement('button');
            yesBtn.className = 'btn btn-primary';
            yesBtn.style.padding = '0.25rem 0.75rem';
            yesBtn.style.fontSize = '0.85rem';
            yesBtn.style.minWidth = '50px';
            yesBtn.textContent = 'Yes';
            yesBtn.onclick = async () => {
                showRemovingState(box, 'Removing affinity data...');
                try {
                    const res = await fetch('/api/remove-affinity-file', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ filename: fileData.name })
                    });
                    const resData = await parseJsonResponse(res);
                    if (res.ok && Array.isArray(resData.all_files)) {
                        applyUploadResponse('affinity', resData);
                        announceStatus('File removed.');
                    } else {
                        showError(uploadError, 'Could not remove the file. Please try again.');
                    }
                } catch (e) {
                    showError(uploadError, 'Could not remove the file. Please try again.');
                }
                resetOptSettingsToDefault();
                renderAffinityFiles();
            };

            const noBtn = document.createElement('button');
            noBtn.className = 'btn btn-secondary';
            noBtn.style.padding = '0.25rem 0.75rem';
            noBtn.style.fontSize = '0.85rem';
            noBtn.style.minWidth = '50px';
            noBtn.textContent = 'No';
            noBtn.onclick = () => renderAffinityFiles();

            btnContainer.appendChild(yesBtn);
            btnContainer.appendChild(noBtn);

            box.appendChild(msg);
            box.appendChild(btnContainer);
        };

        rightSide.appendChild(deleteBtn);
        box.appendChild(leftSide);
        box.appendChild(rightSide);
        fileInfo.appendChild(box);
    });

    // Reconcile cumulative lists and counts
    let allCompounds = [];
    let allTargets = [];
    let totalCompounds = 0;
    let totalTargets = 0;
    let totalDatapoints = 0;

    if (uploadedAffinityFilesData.length > 0 && affinityAggregate && affinityAggregate.allCompounds) {
        allCompounds = affinityAggregate.allCompounds || [];
        allTargets = affinityAggregate.allTargets || [];
        totalCompounds = affinityAggregate.totalCompounds !== undefined ? affinityAggregate.totalCompounds : allCompounds.length;
        totalTargets = affinityAggregate.totalTargets !== undefined ? affinityAggregate.totalTargets : allTargets.length;
        totalDatapoints = affinityAggregate.totalDatapoints || 0;
    } else {
        uploadedAffinityFilesData.forEach(f => {
            if (f.data) {
                if (Array.isArray(f.data.compounds)) allCompounds.push(...f.data.compounds);
                if (Array.isArray(f.data.targets)) allTargets.push(...f.data.targets);
                totalDatapoints += (f.data.num_datapoints || 0);
            }
        });
        allCompounds = [...new Set(allCompounds)];
        allTargets = [...new Set(allTargets)];
        totalCompounds = allCompounds.length;
        totalTargets = allTargets.length;
    }

    if (totalTargets === 0 && totalCompounds === 0) {
        if (affinitySummary) affinitySummary.style.display = 'none';
        if (thresholdControl) thresholdControl.style.display = 'none';
        if (buildMatrixBtn) buildMatrixBtn.disabled = true;
        return;
    }

    if (affinitySummary) {
        affinitySummary.style.display = 'block';

        const cmpdCountEl = $('#affinityCompoundCount');
        const tgtCountEl = $('#affinityTargetCount');
        const ptsCountEl = $('#affinityPointsCount');
        const cmpdListEl = $('#affinityCompoundList');
        const tgtListEl = $('#affinityTargetList');

        if (cmpdCountEl) cmpdCountEl.textContent = totalCompounds;
        if (tgtCountEl) tgtCountEl.textContent = totalTargets;
        if (ptsCountEl) ptsCountEl.textContent = totalDatapoints;

        // Compound List
        if (cmpdListEl) {
            cmpdListEl.innerHTML = '';
            allCompounds.forEach(c => {
                const item = document.createElement('div');
                item.className = 'target-list-item';

                const textSpan = document.createElement('span');
                textSpan.textContent = affinityAggregate?.compoundLabels?.[c] || c;

                const delBtn = document.createElement('span');
                delBtn.innerHTML = svgIcon('x');
                delBtn.className = 'target-list-delete';
                delBtn.title = 'Remove compound';
                delBtn.onclick = () => {
                    item.innerHTML = '';

                    const compoundName = c.split(' ->')[0];
                    const msg = document.createElement('span');
                    msg.textContent = `Are you sure you want to remove the compound ${compoundName}?`;
                    msg.style.color = '#ff4a4a';

                    const btnContainer = document.createElement('div');
                    btnContainer.style.display = 'flex';
                    btnContainer.style.gap = '8px';

                    const yesBtn = document.createElement('button');
                    yesBtn.className = 'btn btn-primary';
                    yesBtn.style.padding = '0.15rem 0.5rem';
                    yesBtn.style.fontSize = '0.75rem';
                    yesBtn.style.minWidth = '40px';
                    yesBtn.textContent = 'Yes';
                    yesBtn.onclick = async () => {
                        showRemovingState(item, 'Removing compound...');
                        let removed = false;
                        try {
                            const res = await fetch('/api/remove-affinity-compound', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ compound: c }),
                            });
                            const resData = await parseJsonResponse(res);
                            if (res.ok && Array.isArray(resData.all_files)) {
                                removed = true;
                                applyUploadResponse('affinity', resData);
                                if (resData.num_compounds === 0 || resData.num_targets === 0) {
                                    uploadedAffinityFilesData = [];
                                    sessionStorage.removeItem('uploadedAffinityFilesData');
                                }
                            }
                        } catch (e) { }
                        announceStatus(removed ? 'Compound removed.' : 'Could not remove the compound.');
                        resetOptSettingsToDefault();
                        renderAffinityFiles();
                    };

                    const noBtn = document.createElement('button');
                    noBtn.className = 'btn btn-secondary';
                    noBtn.style.padding = '0.15rem 0.5rem';
                    noBtn.style.fontSize = '0.75rem';
                    noBtn.style.minWidth = '40px';
                    noBtn.textContent = 'No';
                    noBtn.onclick = () => renderAffinityFiles();

                    btnContainer.appendChild(yesBtn);
                    btnContainer.appendChild(noBtn);

                    item.appendChild(msg);
                    item.appendChild(btnContainer);
                };

                item.appendChild(textSpan);
                item.appendChild(delBtn);
                cmpdListEl.appendChild(item);
            });
        }

        // Target List
        if (tgtListEl) {
            tgtListEl.innerHTML = '';
            allTargets.forEach(t => {
                const item = document.createElement('div');
                item.className = 'target-list-item';

                const textSpan = document.createElement('span');
                textSpan.textContent = affinityAggregate?.targetLabels?.[t] || t;

                const delBtn = document.createElement('span');
                delBtn.innerHTML = svgIcon('x');
                delBtn.className = 'target-list-delete';
                delBtn.title = 'Remove target';
                delBtn.onclick = () => {
                    item.innerHTML = '';

                    const targetName = t.split(' ->')[0];
                    const msg = document.createElement('span');
                    msg.textContent = `Are you sure you want to remove the target ${targetName}?`;
                    msg.style.color = '#ff4a4a';

                    const btnContainer = document.createElement('div');
                    btnContainer.style.display = 'flex';
                    btnContainer.style.gap = '8px';

                    const yesBtn = document.createElement('button');
                    yesBtn.className = 'btn btn-primary';
                    yesBtn.style.padding = '0.15rem 0.5rem';
                    yesBtn.style.fontSize = '0.75rem';
                    yesBtn.style.minWidth = '40px';
                    yesBtn.textContent = 'Yes';
                    yesBtn.onclick = async () => {
                        showRemovingState(item, 'Removing target...');
                        let removed = false;
                        try {
                            const res = await fetch('/api/remove-affinity-target', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ target: t }),
                            });
                            const resData = await parseJsonResponse(res);
                            if (res.ok && Array.isArray(resData.all_files)) {
                                removed = true;
                                applyUploadResponse('affinity', resData);
                                if (resData.num_compounds === 0 || resData.num_targets === 0) {
                                    uploadedAffinityFilesData = [];
                                    sessionStorage.removeItem('uploadedAffinityFilesData');
                                }
                            }
                        } catch (e) { }
                        announceStatus(removed ? 'Target removed.' : 'Could not remove the target.');
                        resetOptSettingsToDefault();
                        renderAffinityFiles();
                    };

                    const noBtn = document.createElement('button');
                    noBtn.className = 'btn btn-secondary';
                    noBtn.style.padding = '0.15rem 0.5rem';
                    noBtn.style.fontSize = '0.75rem';
                    noBtn.style.minWidth = '40px';
                    noBtn.textContent = 'No';
                    noBtn.onclick = () => renderAffinityFiles();

                    btnContainer.appendChild(yesBtn);
                    btnContainer.appendChild(noBtn);

                    item.appendChild(msg);
                    item.appendChild(btnContainer);
                };

                item.appendChild(textSpan);
                item.appendChild(delBtn);
                tgtListEl.appendChild(item);
            });
        }
    }

    if (totalTargets >= 2 && totalCompounds > 0) {
        thresholdControl.style.display = 'block';
        buildMatrixBtn.disabled = false;
    } else {
        thresholdControl.style.display = 'none';
        buildMatrixBtn.disabled = true;
    }
}

// Replaces a list row with a progress message while its removal request runs.
function removingIndicator(text) {
    const msg = document.createElement('span');
    msg.className = 'target-list-removing';
    const spinner = document.createElement('span');
    spinner.className = 'spinner spinner-sm';
    const label = document.createElement('span');
    label.textContent = text;
    msg.appendChild(spinner);
    msg.appendChild(label);
    return msg;
}

function showRemovingState(item, text) {
    item.innerHTML = '';
    item.appendChild(removingIndicator(text));
    announceStatus(text);
}

// Swap a Remove All confirmation for a spinner; the caller removes it when done.
function showRemoveAllProgress(confirmEl, text) {
    confirmEl.style.display = 'none';
    const msg = removingIndicator(text);
    confirmEl.after(msg);
    announceStatus(text);
    return msg;
}

// Screen readers announce text changes in the page's hidden #removalStatus region.
function announceStatus(text) {
    const region = $('#removalStatus');
    if (region) region.textContent = text;
}

// Build Matrix button
buildMatrixBtn.addEventListener('click', async () => {
    buildMatrixBtn.disabled = true;
    const removeTargets = document.getElementById('removeTargets')?.checked ?? true;

    if (uploadMode === 'affinity') {
        const body = {
            selectivity_threshold: parseFloat(selectivityThreshold.value) || 0.0,
            remove_targets: removeTargets,
        };

        try {
            const res = await fetch('/api/build-matrix-from-affinity', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await parseJsonResponse(res);

            if (!res.ok) {
                showError(uploadError, data.error || 'Failed to start affinity pipeline');
                buildMatrixBtn.disabled = false;
                return;
            }

            resetOptSettingsToDefault();
            goToStep(2);
            startPipelinePolling();
        } catch (err) {
            showError(uploadError, `Network error: ${err.message}`);
            buildMatrixBtn.disabled = false;
        }
        return;
    }

    const body = {
        chembl_ids: uploadedChemblIds,
        selectivity_threshold: Number.isNaN(parseFloat(selectivityThreshold.value)) ? 0.5 : parseFloat(selectivityThreshold.value),
        remove_targets: removeTargets,
        matched_count: uploadedMatchedCount
    };

    try {
        const res = await fetch('/api/build-matrix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await parseJsonResponse(res);

        if (!res.ok) {
            showError(uploadError, data.error || 'Failed to start pipeline');
            buildMatrixBtn.disabled = false;
            return;
        }

        resetOptSettingsToDefault();
        goToStep(2);
        startPipelinePolling();

    } catch (err) {
        showError(uploadError, `Network error: ${err.message}`);
        buildMatrixBtn.disabled = false;
    }
});


// ═══════════════════════════════════════════════════════════════
//  STEP 2: PIPELINE PROGRESS
// ═══════════════════════════════════════════════════════════════

// Polls until cancelled. After roughly five seconds of failed requests it reports
// the lost connection once, and reports recovery on the next successful response.
function createPoller(url, interval, onData, {onConnectionLost, onConnectionRestored} = {}) {
    let active = true, timer, failures = 0;
    const failuresBeforeNotice = Math.max(3, Math.ceil(5000 / interval));
    const controller = new AbortController();
    const poll = async () => {
        let data = null;
        try {
            const res = await fetch(typeof url === 'function' ? url() : url,
                                    {signal: controller.signal});
            if (!res.ok) throw new Error(`Status request failed (${res.status})`);
            data = await res.json();
        } catch (err) {
            // A later poll may recover; cancellation never schedules another one.
            if (active && ++failures === failuresBeforeNotice && onConnectionLost) onConnectionLost();
        }
        try {
            if (active && data !== null) {
                if (failures >= failuresBeforeNotice && onConnectionRestored) onConnectionRestored();
                failures = 0;
                await onData(data);
            }
        } catch (err) {
            console.error('Failed to apply a status update:', err);
        } finally {
            if (active) timer = setTimeout(poll, interval);
        }
    };
    timer = setTimeout(poll, interval);
    return {cancel() { active = false; clearTimeout(timer); controller.abort(); }};
}

const CONNECTION_LOST_MESSAGE = 'Lost contact with the server. Retrying…';

// Poller callbacks that show a lost connection in a step's error box without hiding real errors.
function connectionNotice(el) {
    return {
        onConnectionLost: () => showError(el, CONNECTION_LOST_MESSAGE),
        onConnectionRestored: () => {
            if (el.textContent === CONNECTION_LOST_MESSAGE) el.style.display = 'none';
        },
    };
}

// "1:05", or "1:02:05" past an hour.
function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = String(total % 60).padStart(2, '0');
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

function startPipelinePolling() {
    if (pipelinePollTimer) pipelinePollTimer.cancel();
    resetPipelineUI();
    pipelinePollTimer = createPoller('/api/pipeline-status', 2000, data => {
        updatePipelineUI(data);
        if (data.status === 'complete' || data.status === 'error') {
            pipelinePollTimer.cancel();
            pipelinePollTimer = null;
        }
    }, connectionNotice($('#pipelineError')));
}

const PIPELINE_STEP_ICONS = {pending: 'circle', done: 'check', error: 'x-circle'};

// Swap a pipeline step's icon only when its state changes, so polling never churns the DOM.
function setStepIcon(icon, state) {
    if (icon.dataset.state === state) return;
    icon.dataset.state = state;
    icon.innerHTML = state === 'running' ? '<span class="spinner"></span>' : svgIcon(PIPELINE_STEP_ICONS[state]);
}

function resetPipelineUI() {
    const steps = $$('.pipeline-step');
    steps.forEach((s) => {
        s.classList.remove('active', 'completed', 'error');
        setStepIcon(s.querySelector('.step-icon'), 'pending');
    });
    $('#pipelineError').style.display = 'none';
    $('#goToConfigBtn').disabled = true;

    // Reset title
    $('#matrixTitle').innerHTML = `<span class="icon">${svgIcon('settings')}</span> Building Selectivity Matrix`;

    // Set step 1 label dynamically based on mode
    const step1NameEl = document.querySelector('.pipeline-step[data-pipeline="1"] .step-text');
    if (step1NameEl) {
        step1NameEl.textContent = uploadMode === 'affinity'
            ? 'Calculating selectivity matrix'
            : 'Searching for selective compounds';
    }

    // Clear detail texts
    $$('[data-detail]').forEach((d) => d.textContent = '');
}

function updatePipelineUI(data) {
    const currentPipeStep = data.current_step;
    const steps = $$('.pipeline-step');

    steps.forEach((s) => {
        const pStep = parseInt(s.dataset.pipeline);
        const icon = s.querySelector('.step-icon');
        const detailEl = s.querySelector('.step-detail');

        if (pStep < currentPipeStep) {
            s.classList.remove('active', 'error');
            s.classList.add('completed');
            setStepIcon(icon, 'done');
            if (data.step_summaries && data.step_summaries[pStep]) {
                if (detailEl.textContent !== data.step_summaries[pStep]) {
                    detailEl.textContent = data.step_summaries[pStep];
                }
            }

        } else if (pStep === currentPipeStep) {
            if (data.status === 'error') {
                s.classList.remove('active', 'completed');
                s.classList.add('error');
                setStepIcon(icon, 'error');
            } else if (data.status === 'complete') {
                s.classList.remove('active', 'error');
                s.classList.add('completed');
                setStepIcon(icon, 'done');
            } else {
                s.classList.remove('completed', 'error');
                s.classList.add('active');
                setStepIcon(icon, 'running');
            }
            if (data.detail && detailEl.textContent !== data.detail) {
                detailEl.textContent = data.detail;
            }
        } else {
            s.classList.remove('active', 'completed', 'error');
            setStepIcon(icon, 'pending');
        }
    });

    if (data.status === 'complete') {
        // Mark all steps as completed
        steps.forEach((s) => {
            s.classList.remove('active');
            s.classList.add('completed');
            setStepIcon(s.querySelector('.step-icon'), 'done');
            const pStep = parseInt(s.dataset.pipeline);
            if (data.step_summaries && data.step_summaries[pStep]) {
                s.querySelector('.step-detail').textContent = data.step_summaries[pStep];
            }
        });

        // Update the last step detail with final info
        const details = $$('[data-detail]');
        const lastDetail = details[details.length - 1];
        if (lastDetail && data.detail) lastDetail.textContent = data.detail;

        $('#goToConfigBtn').disabled = false;

        // Update title to indicate completion
        $('#matrixTitle').innerHTML = `<span class="icon">${svgIcon('check')}</span> Selectivity Matrix Complete`;
    }

    if (data.status === 'error') {
        showError($('#pipelineError'), data.error || 'Pipeline failed');
    }
}

// Go to Config button
$('#goToConfigBtn').addEventListener('click', async () => {
    goToStep(3);
    await loadDatasetInfo();
});

// Back to Uploads button
// A finished or failed build leaves the uploads valid on the server, so going back
// is free. Abandoning a running build needs a full reset, which discards the uploads.
$('#backToStep1From2Btn').addEventListener('click', async () => {
    if (pipelinePollTimer) {
        const confirmed = await confirmAction({
            title: 'Stop building the matrix?',
            message: "The matrix is still being built. Going back now abandons the build and clears "
                + "your uploaded files, so you'll need to upload them again.",
            confirmLabel: 'Discard and go back',
        });
        if (confirmed) await resetAllState();
        return;
    }

    $('#historyCard').style.display = 'none';
    buildMatrixBtn.disabled = false;
    goToStep(1);
});

// ═══════════════════════════════════════════════════════════════
//  STEP 3: CONFIGURATION & RUN
// ═══════════════════════════════════════════════════════════════

const weightMean = $('#weightMean');
const weightMeanValue = $('#weightMeanValue');
const weightMin = $('#weightMin');
const weightMinValue = $('#weightMinValue');
const allowedMiss = $('#allowedMiss');
const allowedMissValue = $('#allowedMissValue');
const runOptBtn = $('#runOptBtn');
const optStatusIndicator = $('#optStatusIndicator');
const optError = $('#optError');

let lastRenderedGen = -1;

function initHistoryChart() {
    $('#historyCard').style.display = 'block';
    lastRenderedGen = -1;

    const layout = {
        margin: { t: 20, r: 80, l: 60, b: 80 },
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { color: '#9898b8', family: 'Inter, sans-serif' },
        xaxis: { title: 'Generation', gridcolor: 'rgba(255,255,255,0.05)', automargin: true, fixedrange: true },
        yaxis: { title: 'Best Selectivity Score', gridcolor: 'rgba(255,255,255,0.05)', color: '#12f3b9', automargin: true, fixedrange: true },
        yaxis2: { title: 'Lowest Cost (USD)', overlaying: 'y', side: 'right', color: '#9d7cff', gridcolor: 'rgba(0,0,0,0)', automargin: true, fixedrange: true },
        showlegend: true,
        legend: { x: 0, y: 1.1, orientation: 'h' },
        dragmode: false
    };

    const traces = [
        { x: [], y: [], name: 'Selectivity', mode: 'lines+markers', line: { color: '#12f3b9' }, marker: { size: 4 } },
        { x: [], y: [], name: 'Cost', mode: 'lines+markers', line: { color: '#9d7cff' }, yaxis: 'y2', marker: { size: 4 } }
    ];

    Plotly.newPlot('historyChart', traces, layout, {
        responsive: true,
        displayModeBar: false,
        scrollZoom: false,
        doubleClick: false
    });
}

function updateHistoryChart(history) {
    if (!history || history.length === 0) return;

    const x = [];
    const ySel = [];
    const yCost = [];

    history.forEach(h => {
        if (h.generation > lastRenderedGen) {
            x.push(h.generation);
            ySel.push(h.best_selectivity);
            yCost.push(h.best_cost);
        }
    });

    if (x.length > 0) {
        Plotly.extendTraces('historyChart', {
            x: [x, x],
            y: [ySel, yCost]
        }, [0, 1]);
        lastRenderedGen = x[x.length - 1];
    }
}

// ─── Optimization Settings Persistence & Reset ───
// Grow the max-price box with its digits: 100px fits six, wider values widen it.
function sizeMaxPriceInput(el) {
    if (!el) return;
    const digits = String(el.value || el.placeholder || '').length;
    el.style.width = `max(100px, calc(${digits}ch + 2rem + 20px))`;
}

function resetOptSettingsToDefault() {
    try {
        localStorage.removeItem('optilib_opt_settings');
    } catch (e) {
        console.error('Failed to remove stored opt settings', e);
    }

    if (weightMean) weightMean.value = '0.5';
    if (weightMeanValue) weightMeanValue.value = '0.5';
    if (weightMin) weightMin.value = '0.5';
    if (weightMinValue) weightMinValue.value = '0.5';
    updateFormula();

    if (allowedMiss) allowedMiss.value = 10;
    if (allowedMissValue) allowedMissValue.value = 10;

    const ftolEl = $('#ftol');
    if (ftolEl) ftolEl.value = '0.0025';

    const maxPriceToggleEl = $('#maxPriceToggle');
    const maxPriceContainer = $('#maxPriceInputContainer');
    const maxPriceValEl = $('#maxPriceValue');
    if (maxPriceToggleEl) maxPriceToggleEl.checked = false;
    if (maxPriceContainer) maxPriceContainer.style.display = 'none';
    if (maxPriceValEl) {
        maxPriceValEl.value = '1000';
        sizeMaxPriceInput(maxPriceValEl);
    }

    const advToggleEl = $('#advancedSettingsToggle');
    const advContainer = $('#advancedSettingsContainer');
    if (advToggleEl) advToggleEl.checked = false;
    if (advContainer) advContainer.style.display = 'none';

    const popSizeEl = $('#popSize');
    if (popSizeEl) popSizeEl.value = '100';

    const mutEl = $('#mutationMultiplier');
    if (mutEl) mutEl.value = '1.0';

    const maxGenEl = $('#maxGen');
    if (maxGenEl) maxGenEl.value = '1000';

    const termEl = $('#termPeriod');
    if (termEl) termEl.value = '30';
}

function saveOptSettings() {
    try {
        const ftolEl = $('#ftol');
        const maxPriceToggleEl = $('#maxPriceToggle');
        const maxPriceValEl = $('#maxPriceValue');
        const advToggleEl = $('#advancedSettingsToggle');
        const popSizeEl = $('#popSize');
        const mutEl = $('#mutationMultiplier');
        const maxGenEl = $('#maxGen');
        const termEl = $('#termPeriod');

        const settings = {
            weightMean: weightMean ? weightMean.value : '0.5',
            weightMin: weightMin ? weightMin.value : '0.5',
            allowedMiss: allowedMiss ? allowedMiss.value : '10',
            ftol: ftolEl ? ftolEl.value : '0.0025',
            maxPriceEnabled: maxPriceToggleEl ? maxPriceToggleEl.checked : false,
            maxPriceValue: maxPriceValEl ? maxPriceValEl.value : '1000',
            advancedSettingsEnabled: advToggleEl ? advToggleEl.checked : false,
            popSize: popSizeEl ? popSizeEl.value : '100',
            mutationMultiplier: mutEl ? mutEl.value : '1.0',
            maxGen: maxGenEl ? maxGenEl.value : '1000',
            termPeriod: termEl ? termEl.value : '30',
        };
        localStorage.setItem('optilib_opt_settings', JSON.stringify(settings));
    } catch (e) {
        console.error('Failed to save optimization settings', e);
    }
}

function restoreOptSettings() {
    try {
        const saved = localStorage.getItem('optilib_opt_settings');
        if (!saved) return;
        const settings = JSON.parse(saved);
        if (!settings || typeof settings !== 'object') return;

        if (settings.weightMean !== undefined && weightMean && weightMeanValue) {
            const val = parseFloat(settings.weightMean);
            if (!isNaN(val)) {
                const clamped = Math.max(0, Math.min(1, val));
                weightMean.value = clamped.toFixed(1);
                weightMeanValue.value = clamped.toFixed(1);
                if (weightMin && weightMinValue) {
                    weightMin.value = (1 - clamped).toFixed(1);
                    weightMinValue.value = (1 - clamped).toFixed(1);
                }
                updateFormula();
            }
        }

        if (settings.allowedMiss !== undefined && allowedMiss && allowedMissValue) {
            const val = parseInt(settings.allowedMiss, 10);
            if (!isNaN(val)) {
                const clamped = Math.max(0, Math.min(20, val));
                allowedMiss.value = clamped;
                allowedMissValue.value = clamped;
            }
        }

        const ftolEl = $('#ftol');
        if (settings.ftol !== undefined && ftolEl) {
            const val = parseFloat(settings.ftol);
            if (!isNaN(val)) {
                ftolEl.value = val;
            }
        }

        const maxPriceToggleEl = $('#maxPriceToggle');
        const maxPriceContainer = $('#maxPriceInputContainer');
        if (settings.maxPriceEnabled !== undefined && maxPriceToggleEl) {
            maxPriceToggleEl.checked = !!settings.maxPriceEnabled;
            if (maxPriceContainer) {
                maxPriceContainer.style.display = maxPriceToggleEl.checked ? 'block' : 'none';
            }
        }

        const maxPriceValEl = $('#maxPriceValue');
        if (settings.maxPriceValue !== undefined && maxPriceValEl) {
            const val = parseFloat(settings.maxPriceValue);
            if (!isNaN(val)) {
                maxPriceValEl.value = val;
            }
            sizeMaxPriceInput(maxPriceValEl);
        }

        const advToggleEl = $('#advancedSettingsToggle');
        const advContainer = $('#advancedSettingsContainer');
        if (settings.advancedSettingsEnabled !== undefined && advToggleEl) {
            advToggleEl.checked = !!settings.advancedSettingsEnabled;
            if (advContainer) {
                advContainer.style.display = advToggleEl.checked ? 'block' : 'none';
            }
        }

        const popSizeEl = $('#popSize');
        if (settings.popSize !== undefined && popSizeEl) {
            const val = parseInt(settings.popSize, 10);
            if (!isNaN(val)) popSizeEl.value = val;
        }

        const mutEl = $('#mutationMultiplier');
        if (settings.mutationMultiplier !== undefined && mutEl) {
            const val = parseFloat(settings.mutationMultiplier);
            if (!isNaN(val)) mutEl.value = val;
        }

        const maxGenEl = $('#maxGen');
        if (settings.maxGen !== undefined && maxGenEl) {
            const val = parseInt(settings.maxGen, 10);
            if (!isNaN(val)) maxGenEl.value = val;
        }

        const termEl = $('#termPeriod');
        if (settings.termPeriod !== undefined && termEl) {
            const val = parseInt(settings.termPeriod, 10);
            if (!isNaN(val)) termEl.value = val;
        }
    } catch (e) {
        console.error('Failed to restore optimization settings', e);
    }
}

// Info buttons show their data-tooltip text on mouse hover, keyboard focus or
// tap. Each tooltip lives at the end of <body> so no card or chart can clip it,
// and is placed above its button unless there is more room below.
function setupInfoTooltips() {
    const GAP = 8;
    const EDGE = 8;
    let open = null; // { button, tip, pinned }
    let hideTimer = null;

    function place(button, tip) {
        const anchor = button.getBoundingClientRect();
        const width = tip.offsetWidth;
        const height = tip.offsetHeight;
        const viewportWidth = document.documentElement.clientWidth;
        const viewportHeight = document.documentElement.clientHeight;
        let top = anchor.top - height - GAP;
        if (top < EDGE && anchor.bottom + GAP + height <= viewportHeight - EDGE) {
            top = anchor.bottom + GAP;
        }
        let left = anchor.left + anchor.width / 2 - width / 2;
        left = Math.min(Math.max(left, EDGE), Math.max(EDGE, viewportWidth - width - EDGE));
        tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(top, EDGE))}px)`;
    }

    function hide() {
        clearTimeout(hideTimer);
        if (!open) return;
        open.tip.hidden = true;
        delete open.button.dataset.open;
        open = null;
    }

    function show(button, tip, pinned) {
        clearTimeout(hideTimer);
        if (open && open.button !== button) hide();
        tip.hidden = false;
        button.dataset.open = '';
        open = { button, tip, pinned: pinned || (open?.button === button && open.pinned) };
        place(button, tip);
    }

    function hideSoon() {
        clearTimeout(hideTimer);
        // A short delay lets the pointer move from the button onto the tooltip.
        hideTimer = setTimeout(() => {
            if (open && !open.pinned) hide();
        }, 120);
    }

    $$('.info-icon').forEach((button, index) => {
        const text = button.dataset.tooltip;
        if (!text) return;
        const tip = document.createElement('div');
        tip.className = 'info-tooltip';
        tip.id = `infoTooltip${index}`;
        tip.setAttribute('role', 'tooltip');
        tip.textContent = text;
        tip.hidden = true;
        document.body.appendChild(tip);
        button.setAttribute('aria-describedby', tip.id);

        button.addEventListener('pointerenter', (e) => {
            if (e.pointerType === 'mouse') show(button, tip, false);
        });
        button.addEventListener('pointerleave', (e) => {
            if (e.pointerType === 'mouse') hideSoon();
        });
        tip.addEventListener('pointerenter', () => clearTimeout(hideTimer));
        tip.addEventListener('pointerleave', hideSoon);
        button.addEventListener('focus', () => {
            if (button.matches(':focus-visible')) show(button, tip, false);
        });
        button.addEventListener('blur', () => {
            if (open?.button === button) hide();
        });
        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (open?.button === button && open.pinned) hide();
            else show(button, tip, true);
        });
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && open) hide();
    });
    document.addEventListener('pointerdown', (e) => {
        if (open && !open.button.contains(e.target) && !open.tip.contains(e.target)) hide();
    });
    const reposition = () => {
        if (open) place(open.button, open.tip);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, { capture: true, passive: true });
}

function setupOptSettings() {
    restoreOptSettings();

    // Weight Mean & Min listeners
    weightMean.addEventListener('input', () => {
        let val = parseFloat(weightMean.value);
        weightMeanValue.value = val.toFixed(1);
        weightMin.value = (1 - val).toFixed(1);
        weightMinValue.value = (1 - val).toFixed(1);
        updateFormula();
        saveOptSettings();
    });

    weightMeanValue.addEventListener('input', () => {
        let val = parseFloat(weightMeanValue.value);
        if (!isNaN(val)) {
            weightMean.value = val.toFixed(1);
            weightMin.value = (1 - val).toFixed(1);
            weightMinValue.value = (1 - val).toFixed(1);
            updateFormula();
            saveOptSettings();
        }
    });

    weightMeanValue.addEventListener('change', () => {
        let val = parseFloat(weightMeanValue.value);
        if (!isNaN(val)) {
            val = Math.max(0, Math.min(1, val));
            weightMeanValue.value = val.toFixed(1);
            weightMean.value = val.toFixed(1);
            weightMin.value = (1 - val).toFixed(1);
            weightMinValue.value = (1 - val).toFixed(1);
            updateFormula();
            saveOptSettings();
        }
    });

    weightMin.addEventListener('input', () => {
        let val = parseFloat(weightMin.value);
        weightMinValue.value = val.toFixed(1);
        weightMean.value = (1 - val).toFixed(1);
        weightMeanValue.value = (1 - val).toFixed(1);
        updateFormula();
        saveOptSettings();
    });

    weightMinValue.addEventListener('input', () => {
        let val = parseFloat(weightMinValue.value);
        if (!isNaN(val)) {
            weightMin.value = val.toFixed(1);
            weightMean.value = (1 - val).toFixed(1);
            weightMeanValue.value = (1 - val).toFixed(1);
            updateFormula();
            saveOptSettings();
        }
    });

    weightMinValue.addEventListener('change', () => {
        let val = parseFloat(weightMinValue.value);
        if (!isNaN(val)) {
            val = Math.max(0, Math.min(1, val));
            weightMinValue.value = val.toFixed(1);
            weightMin.value = val.toFixed(1);
            weightMean.value = (1 - val).toFixed(1);
            weightMeanValue.value = (1 - val).toFixed(1);
            updateFormula();
            saveOptSettings();
        }
    });

    // Allowed Miss listeners
    allowedMiss.addEventListener('input', () => {
        allowedMissValue.value = parseInt(allowedMiss.value);
        saveOptSettings();
    });

    allowedMissValue.addEventListener('input', () => {
        let val = Math.round(parseFloat(allowedMissValue.value));
        if (!isNaN(val)) {
            allowedMiss.value = val;
            saveOptSettings();
        }
    });

    allowedMissValue.addEventListener('change', () => {
        let val = Math.round(parseFloat(allowedMissValue.value));
        if (!isNaN(val)) {
            val = Math.max(0, Math.min(20, val));
            allowedMissValue.value = val;
            allowedMiss.value = val;
            saveOptSettings();
        }
    });

    // F-Tolerance
    const ftolEl = $('#ftol');
    if (ftolEl) {
        ftolEl.addEventListener('input', saveOptSettings);
        ftolEl.addEventListener('change', saveOptSettings);
    }

    // Maximum Price Limit
    const maxPriceToggleEl = $('#maxPriceToggle');
    const maxPriceContainer = $('#maxPriceInputContainer');
    if (maxPriceToggleEl) {
        maxPriceToggleEl.addEventListener('change', (e) => {
            if (maxPriceContainer) {
                maxPriceContainer.style.display = e.target.checked ? 'block' : 'none';
            }
            saveOptSettings();
        });
    }

    const maxPriceValEl = $('#maxPriceValue');
    if (maxPriceValEl) {
        sizeMaxPriceInput(maxPriceValEl);
        maxPriceValEl.addEventListener('input', () => {
            sizeMaxPriceInput(maxPriceValEl);
            saveOptSettings();
        });
        maxPriceValEl.addEventListener('change', saveOptSettings);
    }

    // Advanced Settings
    const advToggleEl = $('#advancedSettingsToggle');
    const advContainer = $('#advancedSettingsContainer');
    if (advToggleEl) {
        advToggleEl.addEventListener('change', (e) => {
            if (advContainer) {
                advContainer.style.display = e.target.checked ? 'block' : 'none';
            }
            saveOptSettings();
        });
    }

    ['#popSize', '#mutationMultiplier', '#maxGen', '#termPeriod'].forEach(sel => {
        const el = $(sel);
        if (el) {
            el.addEventListener('input', saveOptSettings);
            el.addEventListener('change', saveOptSettings);
        }
    });
}

// Formula display helper
function updateFormula() {
    const fMean = document.getElementById('formulaWeightMean');
    const fMin = document.getElementById('formulaWeightMin');
    if (fMean) fMean.textContent = parseFloat(weightMean.value).toFixed(1);
    if (fMin) fMin.textContent = parseFloat(weightMin.value).toFixed(1);
}

async function loadDatasetInfo() {
    try {
        const res = await fetch('/api/dataset-info');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Dataset request failed (${res.status})`);

        $('#statDrugs').textContent = data.num_drugs.toLocaleString();
        $('#statTargets').textContent = data.num_targets.toLocaleString();
        $('#statCost').textContent = `$${data.total_cost.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;

        // Update pool cost reference in the Maximum Price Limit section
        const poolCostEl = $('#maxPricePoolCost');
        if (poolCostEl) {
            poolCostEl.textContent = `$${data.total_cost.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
        }
    } catch (err) {
        showError(optError, 'Could not load the dataset summary. Reload the page to try again.');
    }
}

// Show that a stop was requested; the button hides once the run actually ends.
function setStopping(stopping) {
    $('#stopOptBtn').disabled = stopping;
    $('#stopOptText').textContent = stopping ? 'Stopping…' : 'Stop Optimization';
}

// Stop Optimization
$('#stopOptBtn').addEventListener('click', async () => {
    setStopping(true);
    try {
        const res = await fetch('/api/stop-opt', { method: 'POST' });
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || 'Could not stop the optimization.');
        }
    } catch (err) {
        setStopping(false);
        showError(optError, err.message || 'Could not stop the optimization.');
    }
});

// Run Optimization
runOptBtn.addEventListener('click', async () => {
    runOptBtn.disabled = true;
    $('#runAgainBtn').disabled = true;

    optError.style.display = 'none';

    const maxPriceEnabled = $('#maxPriceToggle') && $('#maxPriceToggle').checked;
    const body = {
        weight_mean: parseFloat(weightMean.value),
        allowed_miss_pct: parseInt(allowedMiss.value) / 100.0,
        mutation_multiplier: parseFloat($('#mutationMultiplier').value),
        pop_size: parseInt($('#popSize').value),
        max_gen: parseInt($('#maxGen').value),
        ftol: parseFloat($('#ftol').value),
        term_period: parseInt($('#termPeriod').value),
        max_price: maxPriceEnabled ? parseFloat($('#maxPriceValue').value) : null,
    };

    try {
        const res = await fetch('/api/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await res.json();

        if (!res.ok) {
            showError(optError, data.error || 'Failed to start optimization');
            runOptBtn.disabled = false;
            $('#runAgainBtn').disabled = false;
            return;
        }

        saveOptSettings();
        initHistoryChart();
        $('#optCompleteBanner').style.display = 'none';
        $('#optCompleteBanner').classList.remove('visible');
        $('#runAgainBtn').style.display = 'none';
        $('#seeResultsBtn').style.display = 'none';
        runOptBtn.style.display = 'none';
        $('#stopOptBtn').style.display = 'inline-flex';
        $('#stopOptBtn').disabled = false;
        $('#stopOptText').textContent = 'Stop Optimization';
        startOptPolling(body.max_gen, Date.now());

    } catch (err) {
        showError(optError, `Network error: ${err.message}`);
        runOptBtn.disabled = false;
        $('#runAgainBtn').disabled = false;
    }
});

// startedAt is null when the start time is unknown (a run resumed after a page reload);
// it is then rebuilt from the server-reported elapsed_seconds.
function startOptPolling(maxGen = 0, startedAt = null) {
    if (optPollTimer) optPollTimer.cancel();
    let runRevision = null;
    const elapsed = () => (startedAt === null ? null : Date.now() - startedAt);
    optPollTimer = createPoller(() => {
        const cursor = `since_generation=${lastRenderedGen}`;
        return `/api/status?${cursor}${runRevision === null ? '' : `&run_revision=${runRevision}`}`;
    }, 500, data => {
        if (runRevision !== null && runRevision !== data.run_revision) initHistoryChart();
        runRevision = data.run_revision;
        if (data.history && data.history.length > 0) {
            updateHistoryChart(data.history);
        }

        // Update status indicator
        if (startedAt === null && typeof data.elapsed_seconds === 'number') {
            startedAt = Date.now() - data.elapsed_seconds * 1000;
        }

        if (data.status === 'running') {
            optStatusIndicator.style.visibility = 'visible';
            const currentGen = (data.generation || 0).toLocaleString();
            const limit = data.max_gen || maxGen;
            const scale = limit ? ` of up to ${limit.toLocaleString()}` : '';
            const spent = elapsed();
            const timing = spent === null ? '' : ` · ${formatElapsed(spent)} elapsed`;
            $('#optStatusText').textContent = `Optimizing… generation ${currentGen}${scale}${timing}`;
            if (data.stop_requested) setStopping(true);
        }

        if (data.status === 'complete') {
            optPollTimer.cancel();
            optPollTimer = null;
            optStatusIndicator.style.visibility = 'hidden';
            $('#stopOptBtn').style.display = 'none';
            runOptBtn.style.display = 'none';

            // Show the completion banner instead of auto-navigating
            const finalGen = data.generation || '?';
            const total = typeof data.elapsed_seconds === 'number' ? data.elapsed_seconds * 1000 : elapsed();
            showOptCompleteBanner(finalGen, total);
        }

        if (data.status === 'error') {
            optPollTimer.cancel();
            optPollTimer = null;
            showError(optError, data.error || 'Optimization failed');
            optStatusIndicator.style.visibility = 'hidden';
            $('#stopOptBtn').style.display = 'none';
            runOptBtn.style.display = 'inline-flex';
            runOptBtn.disabled = false;
        }

    }, connectionNotice(optError));
}

function showOptCompleteBanner(generations, elapsedMs = null) {
    const banner = $('#optCompleteBanner');
    const text = $('#optCompleteText');
    const timing = elapsedMs === null ? '' : ` in ${formatElapsed(elapsedMs)}`;
    text.textContent = `Optimization Complete: The Algorithm Ran For ${generations} Generations${timing}`;
    banner.style.display = '';
    // Trigger entrance animation
    requestAnimationFrame(() => {
        banner.classList.add('visible');
    });
    // Hide the Run Optimization button since we're done, show Run Again & See Results
    runOptBtn.style.display = 'none';
    $('#runAgainBtn').style.display = 'inline-flex';
    $('#runAgainBtn').disabled = false;
    $('#seeResultsBtn').style.display = 'inline-flex';
}

// See Results button
$('#seeResultsBtn').addEventListener('click', async () => {
    goToStep(4);
    await loadResults();
});

// Run Again button
$('#runAgainBtn').addEventListener('click', () => {
    // The run endpoint resets results only after it accepts the new job.
    runOptBtn.disabled = false;
    runOptBtn.click();
});

async function resetAllState() {
    try {
        const response = await fetch('/api/reset', { method: 'POST' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Reset failed');
        // Public mode: the reset started a new session, so the old link would show "expired".
        const linkInput = $('#resultsLinkInput');
        if (linkInput && data.results_url) linkInput.value = data.results_url;
    } catch (err) {
        showError(currentStep === 2 ? $('#pipelineError') : optError, err.message);
        return;
    }

    if (optPollTimer) {
        optPollTimer.cancel();
        optPollTimer = null;
    }
    if (pipelinePollTimer) {
        pipelinePollTimer.cancel();
        pipelinePollTimer = null;
    }

    // Clear session storage
    sessionStorage.removeItem('uploadedFilesData');
    sessionStorage.removeItem('uploadedAffinityFilesData');
    sessionStorage.removeItem('uploadedAffinityData');
    sessionStorage.removeItem('uploadedPriceFilesData');
    sessionStorage.removeItem('uploadedPriceData');
    sessionStorage.removeItem('currentStep');

    // Clear state variables
    uploadedFilesData = [];
    uploadedAffinityFilesData = [];
    uploadedAffinityData = null;
    uploadedPriceFilesData = [];
    uploadedPriceData = null;
    uploadedChemblIds = [];
    uploadedMatchedCount = 0;

    // Reset file inputs and UI badges
    if (fileInput) fileInput.value = '';
    const priceFileInput = $('#priceFileInput');
    if (priceFileInput) priceFileInput.value = '';
    const priceFileInfo = $('#priceFileInfo');
    if (priceFileInfo) {
        priceFileInfo.style.display = 'none';
        priceFileInfo.innerHTML = '';
    }
    const priceRemoveAllBtnContainer = $('#priceRemoveAllBtnContainer');
    if (priceRemoveAllBtnContainer) priceRemoveAllBtnContainer.style.display = 'none';
    const priceValidationSummary = $('#priceValidationSummary');
    if (priceValidationSummary) priceValidationSummary.style.display = 'none';

    if (uploadError) uploadError.style.display = 'none';
    const pipelineError = $('#pipelineError');
    if (pipelineError) pipelineError.style.display = 'none';
    if (optError) optError.style.display = 'none';

    if (affinitySummary) affinitySummary.style.display = 'none';
    if (validationSummary) validationSummary.style.display = 'none';
    if (fileInfo) fileInfo.style.display = 'none';
    if (removeAllBtnContainer) removeAllBtnContainer.style.display = 'none';
    if (thresholdControl) thresholdControl.style.display = 'none';
    if (buildMatrixBtn) buildMatrixBtn.disabled = true;

    // Reset pipeline UI
    resetPipelineUI();

    // Reset Step 3 elements
    $('#historyCard').style.display = 'none';
    optStatusIndicator.style.visibility = 'hidden';
    runOptBtn.style.display = 'inline-flex';
    runOptBtn.disabled = false;
    $('#stopOptBtn').style.display = 'none';
    $('#runAgainBtn').style.display = 'none';
    $('#seeResultsBtn').style.display = 'none';
    $('#optCompleteBanner').style.display = 'none';
    $('#optCompleteBanner').classList.remove('visible');

    // Reset optimization settings to default
    resetOptSettingsToDefault();

    // Re-render based on current mode
    if (uploadMode === 'target') {
        renderFiles();
    }

    goToStep(1);
}

const START_OVER_CONFIRMATION = {
    title: 'Start over?',
    message: 'This discards your uploaded files, the selectivity matrix and any optimization results.',
    confirmLabel: 'Start Over',
};

// Back button (Start Over)
$('#backToStep1Btn').addEventListener('click', async () => {
    if (await confirmAction(START_OVER_CONFIRMATION)) await resetAllState();
});


// ═══════════════════════════════════════════════════════════════
//  STEP 4: RESULTS DASHBOARD
// ═══════════════════════════════════════════════════════════════

async function loadResults() {
    $('#resultsError').style.display = 'none';
    // Fetch heatmap data once — used by both heatmap and distribution chart
    let heatmapData = null;
    try {
        const res = await fetch('/api/heatmap-data');
        if (res.ok) heatmapData = await res.json();
    } catch (err) {
        console.error('Failed to fetch heatmap data:', err);
    }

    await Promise.all([
        loadComparison(),
        loadParetoChart(),
        loadHeatmap(heatmapData),
        loadDistributionChart(heatmapData),
    ]);

    // Both charts retry the fetch themselves; only report it if the heatmap is still empty.
    if (heatmapData === null && !document.getElementById('heatmapChart')?.data) {
        showError($('#resultsError'), 'Could not load the heatmap and distribution data. Reload the page to try again.');
    }
}

// Outbound links only for well-formed identifiers; text is never parsed as HTML.
const COMPOUND_LINKS = {
    chembl: id => /^CHEMBL\d+$/i.test(id)
        ? 'https://www.ebi.ac.uk/chembl/explore/compound/' + encodeURIComponent(id.toUpperCase()) : null,
    inchikey: key => /^[A-Z]{14}-[A-Z]{10}-[A-Z]$/.test(key)
        ? 'https://pubchem.ncbi.nlm.nih.gov/#query=' + encodeURIComponent(key) : null,
};

function compoundCell(value, kind, className = 'metric-name') {
    const cell = document.createElement('td');
    if (className) cell.className = className;
    const known = value && value !== 'Unknown' ? String(value) : '';
    const href = known && COMPOUND_LINKS[kind] ? COMPOUND_LINKS[kind](known) : null;
    if (href) {
        const link = document.createElement('a');
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = known;
        cell.appendChild(link);
    } else {
        cell.textContent = known || '—';
    }
    return cell;
}

async function loadComparison() {
    try {
        const res = await fetch('/api/results');
        const data = await res.json();

        if (!res.ok) {
            showError($('#resultsError'), data.error || 'Could not load the library comparison.');
            return;
        }

        const { comparison } = data;
        const pool = comparison.pool;
        const lib = comparison.library;
        const pct = comparison.percentages;



        // Build comparison table
        const tbody = $('#comparisonBody');
        tbody.innerHTML = '';

        const metrics = [
            {
                name: 'Total Cost (USD)',
                pool: `$${pool.total_cost.toLocaleString(undefined, { maximumFractionDigits: 0 })}`,
                lib: `$${lib.total_cost.toLocaleString(undefined, { maximumFractionDigits: 0 })}`,
                pctVal: pct.cost,
                goodIfLow: true,
            },
            {
                name: 'Mean Selectivity',
                pool: pool.mean_selectivity.toFixed(2),
                lib: lib.mean_selectivity.toFixed(2),
                pctVal: pct.mean_selectivity,
                goodIfLow: false,
            },
            {
                name: 'Min Selectivity',
                pool: pool.min_selectivity.toFixed(2),
                lib: lib.min_selectivity.toFixed(2),
                pctVal: pct.min_selectivity,
                goodIfLow: false,
            },
            {
                name: 'Targets',
                pool: pool.num_targets,
                lib: lib.num_targets,
                pctVal: pct.targets,
                goodIfLow: false,
            },
            {
                name: 'Compounds',
                pool: pool.num_drugs,
                lib: lib.num_drugs,
                pctVal: pct.drugs,
                goodIfLow: true,
            },
        ];

        metrics.forEach((m) => {
            const row = document.createElement('tr');
            const badgeClass = m.goodIfLow
                ? (m.pctVal <= 50 ? 'good' : m.pctVal <= 80 ? 'neutral' : 'bad')
                : (m.pctVal >= 90 ? 'good' : m.pctVal >= 70 ? 'neutral' : 'bad');

            row.innerHTML = `
                <td class="metric-name">${m.name}</td>
                <td class="value">${m.pool}</td>
                <td class="value">${m.lib} <span class="pct-badge ${badgeClass}">${m.pctVal}%</span></td>
            `;
            tbody.appendChild(row);
        });

        // Render compounds list
        const compoundsBody = $('#compoundsListBody');
        const thCompoundId = $('#thCompoundId');
        const hasCustomAffinity = !!(comparison && comparison.has_custom_affinity !== undefined
            ? comparison.has_custom_affinity
            : (uploadMode === 'affinity'));

        if (thCompoundId) {
            thCompoundId.style.display = hasCustomAffinity ? '' : 'none';
        }

        if (compoundsBody && lib.compounds) {
            compoundsBody.innerHTML = '';
            lib.compounds.forEach((c) => {
                const tr = document.createElement('tr');
                const identifiers = hasCustomAffinity
                    ? [[c.name, null], [c.chembl_id, 'chembl'], [c.inchikey, 'inchikey']]
                    : [[c.chembl_id, 'chembl'], [c.inchikey, 'inchikey']];
                identifiers.forEach(([value, kind]) => tr.appendChild(compoundCell(value, kind)));
                const priceCell = document.createElement('td');
                priceCell.className = 'value';
                priceCell.textContent = `$${Number(c.price || 0).toFixed(2)}`;
                tr.appendChild(priceCell);
                compoundsBody.appendChild(tr);
            });
        }

    } catch (err) {
        console.error('Failed to load comparison:', err);
        showError($('#resultsError'), 'Could not load the library comparison.');
    }
}

async function loadParetoChart() {
    try {
        const res = await fetch('/api/pareto-data');
        const data = await res.json();

        if (!res.ok) {
            showError($('#resultsError'), data.error || 'Could not load the Pareto front.');
            return;
        }

        const points = data.points;
        const bestIdx = data.best_idx;
        const selectedIdx = data.selected_idx !== undefined ? data.selected_idx : bestIdx;

        const weightMeanVal = data.weight_mean !== undefined ? data.weight_mean : (parseFloat($('#weightMean')?.value) || 0.5);
        const weightMinVal = data.weight_min !== undefined ? data.weight_min : (parseFloat($('#weightMin')?.value) || 0.5);
        const wMean = Number(Number(weightMeanVal).toFixed(4));
        const wMin = Number(Number(weightMinVal).toFixed(4));
        const xAxisTitle = `Selectivity Score (${wMean} * Mean Selectivity + ${wMin} * Min Selectivity)`;

        const x = points.map((p) => p[0]);  // Selectivity Score (weight_mean * mean selectivity + weight_min * min selectivity)
        const y = points.map((p) => p[1]);  // Cost

        // Store point indices for click handler
        const pointIndices = points.map((_, i) => i);

        // Get coordinates for the special points
        const selectedX = x[selectedIdx];
        const selectedY = y[selectedIdx];
        const bestX = x[bestIdx];
        const bestY = y[bestIdx];

        // Arrays for conditional styling on the selected point (matching by coordinates for duplicates)
        const hoverTemplates = points.map((_, i) => {
            if (x[i] === selectedX && y[i] === selectedY) return 'Selectivity: %{x:.2f}<br>Cost: $%{y:,.0f}<br><i>Selected</i><extra></extra>';
            if (x[i] === bestX && y[i] === bestY) return 'Selectivity: %{x:.2f}<br>Cost: $%{y:,.0f}<br><i>Best compromise solution, click to select</i><extra></extra>';
            return 'Selectivity: %{x:.2f}<br>Cost: $%{y:,.0f}<br><i>Click to select</i><extra></extra>';
        });
        const hoverBgColors = points.map((_, i) => {
            if (x[i] === selectedX && y[i] === selectedY) return '#ffd43b';
            if (x[i] === bestX && y[i] === bestY) return '#845ef7';
            return 'rgba(56, 217, 169, 0.9)';
        });

        // All points
        const traceAll = {
            x: x,
            y: y,
            mode: 'markers',
            type: 'scatter',
            name: 'Pareto Solutions',
            marker: {
                size: 8,
                color: 'rgba(56, 217, 169, 0.6)',
                line: { width: 1, color: 'rgba(56, 217, 169, 0.9)' },
            },
            hovertemplate: hoverTemplates,
            hoverlabel: { bgcolor: hoverBgColors },
            customdata: pointIndices,
        };

        // Best compromise (star)
        const traceBest = {
            x: [x[bestIdx]],
            y: [y[bestIdx]],
            mode: 'markers',
            type: 'scatter',
            name: 'Best Compromise',
            marker: {
                size: 16,
                color: '#845ef7',
                symbol: 'star',
                line: { width: 2, color: '#fff' },
            },
            hoverinfo: 'skip',
        };

        // Selected solution (ring)
        const traceSelected = {
            x: [x[selectedIdx]],
            y: [y[selectedIdx]],
            mode: 'markers',
            type: 'scatter',
            name: 'Selected',
            marker: {
                size: 18,
                color: 'rgba(0,0,0,0)',
                symbol: 'circle',
                line: { width: 3, color: '#ffd43b' },
            },
            hoverinfo: 'skip',
        };

        const layout = {
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: 'rgba(0,0,0,0.15)',
            font: { family: 'Inter, sans-serif', color: '#9898b8' },
            xaxis: {
                title: { text: xAxisTitle, font: { size: 13, color: '#9898b8' } },
                gridcolor: 'rgba(120, 120, 255, 0.08)',
                zerolinecolor: 'rgba(120, 120, 255, 0.12)',
                automargin: true,
            },
            yaxis: {
                title: { text: 'Total Library Cost (USD)', font: { size: 13, color: '#9898b8' }, standoff: 20 },
                gridcolor: 'rgba(120, 120, 255, 0.08)',
                zerolinecolor: 'rgba(120, 120, 255, 0.12)',
                tickformat: '$,.0f',
            },
            legend: {
                font: { size: 11 },
                bgcolor: 'rgba(0,0,0,0.3)',
                bordercolor: 'rgba(120,120,255,0.1)',
                borderwidth: 1,
                x: 1.02,
                xanchor: 'left',
                y: 1,
                yanchor: 'top',
            },
            margin: { l: 90, r: 180, t: 20, b: 85 },
        };

        Plotly.newPlot('paretoChart', [traceAll, traceBest, traceSelected], layout, {
            responsive: true,
            displayModeBar: false,
        });

        // Click handler — only for trace 0 (the Pareto Solutions dots)
        const chartEl = document.getElementById('paretoChart');
        chartEl.on('plotly_click', async (eventData) => {
            const point = eventData.points[0];
            // Only respond to clicks on trace 0 (Pareto Solutions)
            if (point.curveNumber !== 0) return;

            const clickedIdx = point.customdata;

            // Get coordinates for the special points
            const clickedX = x[clickedIdx];
            const clickedY = y[clickedIdx];
            const bestX = x[bestIdx];
            const bestY = y[bestIdx];

            // Update hover styles based on new selectedIdx
            const newHoverTemplates = points.map((_, i) => {
                if (x[i] === clickedX && y[i] === clickedY) return 'Selectivity: %{x:.4f}<br>Cost: $%{y:,.0f}<br><i>Selected</i><extra></extra>';
                if (x[i] === bestX && y[i] === bestY) return 'Selectivity: %{x:.4f}<br>Cost: $%{y:,.0f}<br><i>Best compromise solution, click to select</i><extra></extra>';
                return 'Selectivity: %{x:.4f}<br>Cost: $%{y:,.0f}<br><i>Click to select</i><extra></extra>';
            });
            const newHoverBgColors = points.map((_, i) => {
                if (x[i] === clickedX && y[i] === clickedY) return '#ffd43b';
                if (x[i] === bestX && y[i] === bestY) return '#845ef7';
                return 'rgba(56, 217, 169, 0.9)';
            });

            // Move the selected ring to the clicked point
            Plotly.restyle('paretoChart', {
                x: [[x[clickedIdx]]],
                y: [[y[clickedIdx]]],
            }, [2]);  // Trace index 2 = traceSelected

            // Update the hover styling for all points
            Plotly.restyle('paretoChart', {
                hovertemplate: [newHoverTemplates],
                'hoverlabel.bgcolor': [newHoverBgColors]
            }, [0]);  // Trace index 0 = traceAll

            // Call backend to switch the active solution
            try {
                const selRes = await fetch('/api/select-solution', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ index: clickedIdx }),
                });
                const selData = await selRes.json();
                if (!selRes.ok) {
                    console.error('Failed to select solution:', selData.error);
                    showError($('#resultsError'), selData.error || 'Could not select that solution.');
                    await loadParetoChart();
                    return;
                }
                $('#resultsError').style.display = 'none';

                // Both charts use the same selected library payload.
                const heatmapResponse = await fetch('/api/heatmap-data');
                if (!heatmapResponse.ok) throw new Error('Could not load the selected library');
                const heatmapData = await heatmapResponse.json();
                await Promise.all([
                    loadComparison(),
                    loadHeatmap(heatmapData),
                    loadDistributionChart(heatmapData),
                ]);
            } catch (err) {
                console.error('Error selecting solution:', err);
                showError($('#resultsError'), 'Could not load the selected library. Try selecting it again.');
            }
        });

    } catch (err) {
        console.error('Failed to load Pareto chart:', err);
        showError($('#resultsError'), 'Could not load the Pareto front.');
    }
}

function heatmapWindow(data, targetNames, compounds,
    targetStart = data.paged ? data.column_offset : 0,
    compoundStart = data.paged ? data.row_offset : 0) {
    const columnOffset = data.paged ? data.column_offset : 0;
    const rowOffset = data.paged ? data.row_offset : 0;
    const firstColumn = targetStart - columnOffset;
    const firstRow = compoundStart - rowOffset;
    const x = Array.from({length: Math.min(40, data.targets.length - firstColumn)}, (_, j) => j + firstColumn + columnOffset);
    const y = Array.from({length: Math.min(20, data.compounds.length - firstRow)}, (_, i) => i + firstRow + rowOffset);
    const z = y.map(i => data.matrix[i - rowOffset].slice(firstColumn, firstColumn + 40));
    return {
        x, y, z,
        targetLabels: x.map(j => data.targets[j - columnOffset]),
        compoundLabels: y.map(i => compounds[i - rowOffset]),
        text: z.map(row => row.map(value => value === null ? 'No Data' : value.toFixed(2))),
        customdata: y.map(i => x.map(j => [compounds[i - rowOffset], targetNames[j - columnOffset]])),
    };
}

let heatmapRequest = 0;
let cancelHeatmap = null;
async function loadHeatmap(prefetchedData) {
    const requestId = ++heatmapRequest;
    if (cancelHeatmap) cancelHeatmap();
    const controller = new AbortController();
    let tileController = null, pendingFrame = null;
    cancelHeatmap = () => {
        controller.abort();
        if (tileController) tileController.abort();
        if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
    };
    try {
        let data = prefetchedData;
        if (!data) {
            const res = await fetch('/api/heatmap-data', {signal: controller.signal});
            data = await res.json();
            if (!res.ok) return;
        }
        if (requestId !== heatmapRequest) return;

        const targetNamesFor = (tile) => (tile.target_names || tile.targets).map((name, j) => {
            const symbol = tile.targets[j];
            return (name && name !== symbol) ? `${name} (${symbol})` : symbol;
        });
        const compoundLabelsFor = (tile) => tile.compounds.map((s) => (s && s.length > 30) ? s.substring(0, 27) + '...' : (s || 'Unknown'));
        const targetNames = targetNamesFor(data);

        const truncCompounds = compoundLabelsFor(data);
        const initialWindow = heatmapWindow(data, targetNames, truncCompounds);
        const xIndices = initialWindow.x;
        const yIndices = initialWindow.y;
        // Scan numeric values once without allocating per-cell display metadata.
        let zmin = data.paged ? data.zmin : Infinity, zmax = data.paged ? data.zmax : -Infinity;
        if (!data.paged) {
            for (const row of data.matrix) {
                for (const value of row) {
                    if (Number.isFinite(value)) { zmin = Math.min(zmin, value); zmax = Math.max(zmax, value); }
                }
            }
        }
        if (!Number.isFinite(zmin) || !Number.isFinite(zmax)) { zmin = 0; zmax = 1; }
        else if (zmin === zmax) { zmin -= 0.5; zmax += 0.5; }

        const trace = {
            ...initialWindow,
            zmin, zmax, zauto: false,
            type: 'heatmap',
            colorscale: 'Viridis',
            showscale: true,
            hovertemplate: 'Target: %{customdata[1]}<br>Compound: %{customdata[0]}<br>Selectivity: %{text}<extra></extra>',
            colorbar: {
                tickfont: { color: '#9898b8', size: 9 },
                len: 0.85,
                thickness: 18,
                x: 1.04,
                xanchor: 'left',
                xpad: 0,
                outlinewidth: 0,
            },
        };

        const TARGET_WINDOW = 40;
        const COMPOUND_WINDOW = 20;
        const numTargets = data.paged ? data.total_columns : data.targets.length;
        const numCompounds = data.paged ? data.total_rows : data.compounds.length;

        const hasManyTargets = numTargets > TARGET_WINDOW;
        const hasManyCompounds = numCompounds > COMPOUND_WINDOW;

        const initialTargetStart = data.paged ? data.column_offset : 0;
        const initialCompoundStart = data.paged ? data.row_offset : 0;
        const initialTargetCount = xIndices.length;
        const initialCompoundCount = yIndices.length;

        // Setup sliders display before Plotly.newPlot so container width is accurately allocated
        const targetSliderWrapper = $('#heatmapTargetSliderWrapper');
        const targetRangeSlider = $('#heatmapTargetRangeSlider');
        const targetRangeText = $('#heatmapTargetSliderRangeText');
        const targetTotalText = $('#heatmapTargetSliderTotalText');
        const targetSubtext = $('#heatmapTargetSliderSubtext');
        const targetMinLabel = $('#heatmapTargetSliderMinLabel');
        const targetMaxLabel = $('#heatmapTargetSliderMaxLabel');

        if (targetSliderWrapper && targetRangeSlider) {
            if (hasManyTargets) {
                targetSliderWrapper.style.display = 'block';
                targetRangeSlider.min = 0;
                targetRangeSlider.max = numTargets - TARGET_WINDOW;
                targetRangeSlider.value = initialTargetStart;
                if (targetTotalText) targetTotalText.textContent = `of ${numTargets}`;
                if (targetMinLabel) targetMinLabel.textContent = `1`;
                if (targetMaxLabel) targetMaxLabel.textContent = `${numTargets}`;
            } else {
                targetSliderWrapper.style.display = 'none';
            }
        }

        const compoundSliderWrapper = $('#heatmapCompoundSliderWrapper');
        const compoundRangeSlider = $('#heatmapCompoundRangeSlider');
        const compoundRangeText = $('#heatmapCompoundSliderRangeText');
        const compoundTotalText = $('#heatmapCompoundSliderTotalText');
        const compoundStartEl = $('#heatmapCompoundSliderStart');
        const compoundEndEl = $('#heatmapCompoundSliderEnd');
        const compoundSubtext = $('#heatmapCompoundSliderSubtext');
        const compoundMinLabel = $('#heatmapCompoundSliderMinLabel');
        const compoundMaxLabel = $('#heatmapCompoundSliderMaxLabel');

        if (compoundSliderWrapper && compoundRangeSlider) {
            if (hasManyCompounds) {
                compoundSliderWrapper.style.display = 'flex';
                compoundRangeSlider.min = 0;
                compoundRangeSlider.max = numCompounds - COMPOUND_WINDOW;
                compoundRangeSlider.value = initialCompoundStart;
                if (compoundTotalText) compoundTotalText.textContent = `of ${numCompounds}`;
                if (compoundMinLabel) compoundMinLabel.textContent = `1`;
                if (compoundMaxLabel) compoundMaxLabel.textContent = `${numCompounds}`;
            } else {
                compoundSliderWrapper.style.display = 'none';
            }
        }

        const layout = {
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: 'rgba(255,255,255,0.08)',
            font: { family: 'Inter, sans-serif', color: '#9898b8', size: 10 },
            xaxis: {
                title: false,
                showgrid: false,
                zeroline: false,
                showline: false,
                side: 'top',
                automargin: false,
                tickmode: 'array',
                tickvals: xIndices,
                ticktext: initialWindow.targetLabels,
                tickfont: { color: '#9898b8', size: 10 },
                tickangle: -90,
                range: [initialTargetStart - 0.5, initialTargetStart + initialTargetCount - 0.5],
                fixedrange: true,
            },
            yaxis: {
                autorange: false,
                showgrid: false,
                zeroline: false,
                showline: false,
                tickmode: 'array',
                tickvals: yIndices,
                ticktext: initialWindow.compoundLabels,
                range: [initialCompoundStart + initialCompoundCount - 0.5, initialCompoundStart - 0.5],
                title: false,
                automargin: false,
                tickfont: { color: '#9898b8', size: 10 },
                fixedrange: true,
            },
            margin: { l: 95, r: 95, t: 65, b: 25 },
            dragmode: false,
            annotations: [
                {
                    text: 'Selectivity',
                    font: { family: 'Inter, sans-serif', size: 10, color: '#9898b8' },
                    xref: 'paper',
                    yref: 'paper',
                    x: 1.04,
                    y: 0.925,
                    yshift: -5,
                    xanchor: 'center',
                    xshift: 9,
                    yanchor: 'bottom',
                    showarrow: false,
                }
            ],
        };

        await Plotly.newPlot('heatmapChart', [trace], layout, {
            responsive: true,
            displayModeBar: false,
            scrollZoom: false,
            doubleClick: false,
        });
        if (requestId !== heatmapRequest) return;

        // Ensure proper chart dimensions inside flex container
        requestAnimationFrame(() => {
            Plotly.Plots.resize('heatmapChart');
        });

        // Attach resize observer to heatmap container if available
        const heatmapEl = document.getElementById('heatmapChart');
        if (heatmapEl && !heatmapEl._roAttached && window.ResizeObserver) {
            heatmapEl._roAttached = true;
            const ro = new ResizeObserver(() => {
                Plotly.Plots.resize('heatmapChart');
            });
            ro.observe(heatmapEl);
        }

        // Keep a bounded set of numeric buffers; hover metadata is made only for
        // the visible 20 × 40 cells, including when a full small library is ready.
        const CACHE_CELLS = 50000;
        const cachedTiles = [];
        let cachedCells = 0;
        const rememberTile = (tile) => {
            if (data.paged && tile.revision !== data.revision) return false;
            if (tile.paged && cachedTiles.some(entry => !entry.tile.paged)) return true;
            const cells = tile.compounds.length * tile.targets.length;
            if (data.paged && cells > CACHE_CELLS) return false;
            if (!tile.paged) { cachedTiles.length = 0; cachedCells = 0; }
            cachedTiles.push({
                tile, cells,
                targetNames: tile === data ? targetNames : targetNamesFor(tile),
                compounds: tile === data ? truncCompounds : compoundLabelsFor(tile),
            });
            cachedCells += cells;
            while (data.paged && (cachedCells > CACHE_CELLS || cachedTiles.length > 5)) cachedCells -= cachedTiles.shift().cells;
            return true;
        };
        const cachedWindow = (row, column) => {
            for (let i = cachedTiles.length - 1; i >= 0; i--) {
                const entry = cachedTiles[i], tile = entry.tile;
                const ro = tile.paged ? tile.row_offset : 0, co = tile.paged ? tile.column_offset : 0;
                if (row < ro || column < co ||
                    Math.min(row + COMPOUND_WINDOW, numCompounds) > ro + tile.compounds.length ||
                    Math.min(column + TARGET_WINDOW, numTargets) > co + tile.targets.length) continue;
                cachedTiles.splice(i, 1);
                cachedTiles.push(entry);
                return {tile, view: heatmapWindow(tile, entry.targetNames, entry.compounds, column, row)};
            }
            return null;
        };
        const bufferUrl = (row, column) => {
            const ro = Math.max(0, Math.min(numCompounds - 100, row - 40));
            const co = Math.max(0, Math.min(numTargets - 100, column - 30));
            return `/api/heatmap-data?row_offset=${ro}&column_offset=${co}&row_count=100&column_count=100`;
        };
        rememberTile(data);

        let targetStart = initialTargetStart, compoundStart = initialCompoundStart, tileRequest = 0, pendingTile = null;
        const fetchBuffer = (url) => {
            if (pendingTile && pendingTile.url === url && !pendingTile.controller.signal.aborted) return pendingTile.promise;
            if (tileController) tileController.abort();
            tileController = new AbortController();
            const pending = {url, controller: tileController};
            pendingTile = pending;
            pending.promise = (async () => {
                const response = await fetch(url, {signal: pending.controller.signal});
                if (!response.ok) return;
                const tile = await response.json();
                if (requestId !== heatmapRequest || pending.controller.signal.aborted) return;
                rememberTile(tile);
            })().finally(() => {
                if (pendingTile === pending) pendingTile = null;
            });
            return pending.promise;
        };
        const renderWindow = () => {
            const sequence = ++tileRequest;
            if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
            pendingFrame = requestAnimationFrame(async () => {
                pendingFrame = null;
                try {
                    if (requestId !== heatmapRequest) return;
                    const row = compoundStart, column = targetStart;
                    let cached = cachedWindow(row, column);
                    if (!cached) {
                        await fetchBuffer(bufferUrl(row, column));
                        cached = cachedWindow(row, column);
                    } else if (tileController) {
                        tileController.abort();
                    }
                    if (!cached || requestId !== heatmapRequest || sequence !== tileRequest) return;
                    const {view, tile} = cached;
                    await Plotly.update('heatmapChart', {
                        z: [view.z], x: [view.x], y: [view.y],
                        text: [view.text], customdata: [view.customdata],
                    }, {
                        'xaxis.tickvals': view.x, 'xaxis.ticktext': view.targetLabels,
                        'yaxis.tickvals': view.y, 'yaxis.ticktext': view.compoundLabels,
                        'xaxis.range': [view.x[0] - 0.5, view.x[0] + view.x.length - 0.5],
                        'yaxis.range': [view.y[0] + view.y.length - 0.5, view.y[0] - 0.5],
                    });
                    if (requestId === heatmapRequest && sequence === tileRequest) {
                        updateTargetSliderView(column);
                        updateCompoundSliderView(row, tile);
                    }
                } catch (err) {
                    if (err.name !== 'AbortError') console.error('Failed to load heatmap window:', err);
                }
            });
        };

        const updateTargetSliderView = (startIdx) => {
            const endIdx = Math.min(startIdx + TARGET_WINDOW, numTargets);
            if (targetRangeText) targetRangeText.textContent = `${startIdx + 1}–${endIdx}`;
            if (targetTotalText) targetTotalText.textContent = `of ${numTargets}`;
        };
        const updateCompoundSliderView = (startIdx, tile = data) => {
            const endIdx = Math.min(startIdx + COMPOUND_WINDOW, numCompounds);
            if (compoundRangeText) compoundRangeText.textContent = `${startIdx + 1}–${endIdx}`;
            if (compoundTotalText) compoundTotalText.textContent = `of ${numCompounds}`;
            if (!tile) return;
            const compounds = tile === data ? truncCompounds : compoundLabelsFor(tile);
            const offset = tile.paged ? tile.row_offset : 0;
            if (compoundStartEl) compoundStartEl.textContent = compounds[startIdx - offset] || '';
            if (compoundEndEl) compoundEndEl.textContent = compounds[endIdx - offset - 1] || '';
            if (compoundSubtext) compoundSubtext.title = `${tile.compounds[startIdx - offset]} → ${tile.compounds[endIdx - offset - 1]}`;
        };

        // Setup 40-target window slider interactions
        if (targetSliderWrapper && targetRangeSlider && hasManyTargets) {
            updateTargetSliderView(initialTargetStart);

            targetRangeSlider.oninput = (e) => {
                const startIdx = parseInt(e.target.value, 10);
                updateTargetSliderView(startIdx);
                targetStart = startIdx;
                renderWindow();
            };
        }

        // Setup 20-compound window slider interactions
        if (compoundSliderWrapper && compoundRangeSlider && hasManyCompounds) {
            updateCompoundSliderView(initialCompoundStart);

            const vContainer = document.getElementById('heatmapVSliderContainer');
            if (vContainer && compoundRangeSlider) {
                const syncSliderHeight = () => {
                    const h = vContainer.clientHeight;
                    if (h > 40) {
                        compoundRangeSlider.style.width = `${h}px`;
                    }
                };
                syncSliderHeight();
                requestAnimationFrame(syncSliderHeight);
                setTimeout(syncSliderHeight, 50);
                setTimeout(syncSliderHeight, 150);
                setTimeout(syncSliderHeight, 400);
                if (!vContainer._roAttached && window.ResizeObserver) {
                    vContainer._roAttached = true;
                    const ro = new ResizeObserver(() => syncSliderHeight());
                    ro.observe(vContainer);
                }
            }

            compoundRangeSlider.oninput = (e) => {
                const startIdx = parseInt(e.target.value, 10);
                updateCompoundSliderView(startIdx, data.paged ? null : data);
                compoundStart = startIdx;
                renderWindow();
            };
        }

        // Handle double-click reset on heatmap
        if (heatmapEl && heatmapEl.on) {
            heatmapEl.on('plotly_doubleclick', () => false);
        }

        if (data.paged && (hasManyTargets || hasManyCompounds)) {
            const url = numCompounds <= 1000 && numTargets <= 1000 && numCompounds * numTargets <= CACHE_CELLS ? '/api/heatmap-data?preload=1' :
                bufferUrl(initialCompoundStart, initialTargetStart);
            // Warm data after the first chart is visible. A failed preload leaves
            // ordinary bounded tile loading available to either slider.
            fetch(url, {signal: controller.signal}).then(async (response) => {
                if (!response.ok) return;
                const tile = await response.json();
                if (requestId !== heatmapRequest || controller.signal.aborted || !rememberTile(tile)) return;
                if (targetStart !== initialTargetStart || compoundStart !== initialCompoundStart) renderWindow();
            }).catch((err) => {
                if (err.name !== 'AbortError') console.error('Failed to preload heatmap:', err);
            });
        }

    } catch (err) {
        if (err.name !== 'AbortError') console.error('Failed to load heatmap:', err);
    }
}

async function loadDistributionChart(prefetchedData) {
    try {
        let data = prefetchedData;
        if (!data) {
            const res = await fetch('/api/heatmap-data');
            data = await res.json();
            if (!res.ok) return;
        }

        const numTargets = data.targets.length;
        const numCompounds = data.matrix.length;
        const targetNames = data.target_names || data.targets;

        let stats = [];
        if (data.distribution) {
            stats = data.distribution.map(item => {
                // Older selection artifacts contain 'Preferred name (Symbol)'.
                // Keep names in hover text and use compact symbols on the axis.
                const parsed = String(item.target).match(/^(.*?)\s*\(([^()]+)\)$/);
                const symbol = parsed ? parsed[2].trim() : item.target;
                const fullName = item.target_name || (parsed ? parsed[1].trim() : symbol);
                return {...item, target: symbol, fullName,
                    displayName: fullName && fullName !== symbol ? `${fullName} (${symbol})` : symbol};
            });
        } else {

        for (let j = 0; j < numTargets; j++) {
            let col = [];
            for (let i = 0; i < numCompounds; i++) {
                let val = data.matrix[i][j];
                if (val !== null && !isNaN(val)) {
                    col.push(val);
                }
            }

            if (col.length === 0) continue;

            col.sort((a, b) => a - b);

            let max = col[col.length - 1];
            let min = col[0];
            let median = 0;
            let mid = Math.floor(col.length / 2);
            if (col.length % 2 === 0) {
                median = (col[mid - 1] + col[mid]) / 2;
            } else {
                median = col[mid];
            }

            const symbol = data.targets[j];
            const fullName = targetNames[j] || symbol;
            const displayName = (fullName && fullName !== symbol) ? `${fullName} (${symbol})` : symbol;

            stats.push({
                target: symbol,
                fullName: fullName,
                displayName: displayName,
                max: max,
                median: median,
                min: min
            });
        }

        }

        stats.sort((a, b) => b.max - a.max);

        const x = stats.map((s, i) => i);

        const hoverTemplate = '<b>%{customdata[4]}</b><br>Max: %{customdata[0]:.2f}<br>Median: %{customdata[1]:.2f}<br>Min: %{customdata[2]:.2f}<extra></extra>';
        const customData = stats.map(s => [s.max, s.median, s.min, s.target, s.displayName]);

        const minBases = [];
        const minLens = [];
        const medBases = [];
        const medLens = [];
        const maxBases = [];
        const maxLens = [];

        stats.forEach(s => {
            const mn = s.min;
            const md = s.median;
            const mx = s.max;

            // Min Segment (Green)
            if (mn >= 0) {
                minBases.push(0);
                minLens.push(mn);
            } else {
                minBases.push(mn);
                const minTop = Math.min(md, 0);
                minLens.push(minTop - mn);
            }

            // Median Segment (Blue)
            if (md >= 0) {
                const medBase = Math.max(0, mn);
                medBases.push(medBase);
                medLens.push(md - medBase);
            } else {
                medBases.push(md);
                const medTop = Math.min(mx, 0);
                medLens.push(medTop - md);
            }

            // Max Segment (Purple)
            if (mx >= 0) {
                const maxBase = Math.max(0, md);
                maxBases.push(maxBase);
                maxLens.push(mx - maxBase);
            } else {
                maxBases.push(mx);
                maxLens.push(0 - mx);
            }
        });

        const traceMax = {
            x: x,
            y: maxLens,
            base: maxBases,
            name: 'Max',
            type: 'bar',
            marker: { color: 'rgba(132, 94, 247, 0.8)' },
            width: 0.85,
            hovertemplate: hoverTemplate,
            customdata: customData
        };

        const traceMedian = {
            x: x,
            y: medLens,
            base: medBases,
            name: 'Median',
            type: 'bar',
            marker: { color: 'rgba(77, 171, 247, 0.85)' },
            width: 0.85,
            hovertemplate: hoverTemplate,
            customdata: customData
        };

        const traceMin = {
            x: x,
            y: minLens,
            base: minBases,
            name: 'Min',
            type: 'bar',
            marker: { color: 'rgba(56, 217, 169, 0.95)' },
            width: 0.85,
            hovertemplate: hoverTemplate,
            customdata: customData
        };

        const WINDOW_SIZE = 40;
        const hasManyTargets = stats.length > WINDOW_SIZE;
        const initialVisibleCount = Math.min(WINDOW_SIZE, stats.length);

        const layout = {
            barmode: 'overlay',
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: 'rgba(0,0,0,0.15)',
            font: { family: 'Inter, sans-serif', color: '#9898b8' },
            xaxis: {
                title: { text: 'Targets', font: { size: 13, color: '#9898b8' }, standoff: 15 },
                tickvals: stats.map((_, i) => i),
                ticktext: stats.map(s => s.target),
                tickfont: { color: '#9898b8', size: 10 },
                tickangle: -45,
                zeroline: false,
                gridcolor: 'rgba(120, 120, 255, 0.08)',
                range: [-0.5, initialVisibleCount - 0.5],
                automargin: true,
                fixedrange: true,
            },
            yaxis: {
                title: { text: 'Selectivity Score', font: { size: 13, color: '#9898b8' }, standoff: 5 },
                gridcolor: 'rgba(120, 120, 255, 0.08)',
                zeroline: true,
                zerolinecolor: 'rgba(255, 255, 255, 0.45)',
                zerolinewidth: 2,
                ticks: 'outside',
                ticklen: 5,
                tickcolor: 'rgba(0,0,0,0)',
                fixedrange: true,
            },
            legend: {
                font: { size: 11 },
                bgcolor: 'rgba(0,0,0,0.3)',
                bordercolor: 'rgba(120,120,255,0.1)',
                borderwidth: 1,
                x: 1.015,
                xanchor: 'left',
                y: 1,
                yanchor: 'top',
            },
            margin: { l: 55, r: 120, t: 20, b: 90 },
            hovermode: 'closest',
            dragmode: false
        };

        Plotly.newPlot('distributionChart', [traceMax, traceMedian, traceMin], layout, {
            responsive: true,
            displayModeBar: false,
            scrollZoom: false,
            doubleClick: false
        });

        // Setup 40-target window slider
        const sliderWrapper = $('#distributionSliderWrapper');
        const rangeSlider = $('#distributionRangeSlider');
        const rangeText = $('#distributionSliderRangeText');
        const totalText = $('#distributionSliderTotalText');
        const targetsSubtext = $('#distributionSliderTargetsSubtext');
        const minLabel = $('#distributionSliderMinLabel');
        const maxLabel = $('#distributionSliderMaxLabel');

        if (sliderWrapper && rangeSlider) {
            if (hasManyTargets) {
                sliderWrapper.style.display = 'block';
                rangeSlider.min = 0;
                rangeSlider.max = stats.length - WINDOW_SIZE;
                rangeSlider.value = 0;
                if (totalText) totalText.textContent = `of ${stats.length}`;
                if (minLabel) minLabel.textContent = `1`;
                if (maxLabel) maxLabel.textContent = `${stats.length}`;

                const updateSliderView = (startIdx) => {
                    const endIdx = Math.min(startIdx + WINDOW_SIZE, stats.length);
                    if (rangeText) rangeText.textContent = `${startIdx + 1}–${endIdx}`;
                    if (totalText) totalText.textContent = `of ${stats.length}`;
                };

                updateSliderView(0);

                rangeSlider.oninput = (e) => {
                    const startIdx = parseInt(e.target.value, 10);
                    const endIdx = Math.min(startIdx + WINDOW_SIZE, stats.length);
                    updateSliderView(startIdx);
                    Plotly.relayout('distributionChart', {
                        'xaxis.range': [startIdx - 0.5, endIdx - 0.5]
                    });
                };
            } else {
                sliderWrapper.style.display = 'none';
            }
        }

    } catch (err) {
        console.error('Failed to load distribution chart:', err);
    }
}


// Navigation buttons on step 4
$('#backToStep3Btn').addEventListener('click', async () => {
    // Reconfiguration keeps the current result available until a run is admitted.
    // Show the finished-run controls: Start Over, Run Again, See Results.
    runOptBtn.disabled = false;
    runOptBtn.style.display = 'none';
    $('#stopOptBtn').style.display = 'none';
    $('#runAgainBtn').style.display = 'inline-flex';
    $('#runAgainBtn').disabled = false;
    $('#seeResultsBtn').style.display = 'inline-flex';
    optStatusIndicator.style.visibility = 'hidden';
    goToStep(3);
    await loadDatasetInfo();
});

// New run button
$('#newRunBtn').addEventListener('click', async () => {
    if (await confirmAction(START_OVER_CONFIRMATION)) await resetAllState();
});


// ═══════════════════════════════════════════════════════════════
//  UTILITIES
// ═══════════════════════════════════════════════════════════════

function showError(el, message) {
    el.textContent = message;
    el.style.display = 'block';
}

// Ask before discarding work. Resolves true only when the user picks the confirm
// button; Cancel and Escape resolve false.
function confirmAction({title, message, confirmLabel}) {
    const dialog = document.getElementById('confirmDialog');
    if (!dialog || typeof dialog.showModal !== 'function') {
        return Promise.resolve(window.confirm(message));
    }
    document.getElementById('confirmDialogTitle').textContent = title;
    document.getElementById('confirmDialogMessage').textContent = message;
    document.getElementById('confirmDialogConfirm').textContent = confirmLabel;
    dialog.returnValue = '';
    return new Promise((resolve) => {
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
        dialog.showModal();
    });
}

// ═══════════════════════════════════════════════════════════════
//  INITIALIZATION
// ═══════════════════════════════════════════════════════════════

// Global window resize listener to ensure all Plotly charts stay responsive and within bounds
window.addEventListener('resize', () => {
    ['historyChart', 'paretoChart', 'heatmapChart', 'distributionChart'].forEach((id) => {
        const el = document.getElementById(id);
        if (el && el.data) {
            Plotly.Plots.resize(el);
        }
    });
});

// End of app.js
