// Run with: node --test tests/test_frontend_links.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../webapp/static/app.js'), 'utf8');

function section(start, end) {
    const startIndex = source.indexOf(start);
    const endIndex = source.indexOf(end, startIndex + start.length);
    assert.ok(startIndex >= 0 && endIndex > startIndex, `${start} … ${end}`);
    return source.slice(startIndex, endIndex);
}

function element(tag) {
    return {
        tag, children: [], className: '', textContent: '', href: '', target: '', rel: '',
        appendChild(child) { this.children.push(child); return child; },
    };
}

function setup(overrides = {}) {
    const nodes = new Map();
    const $ = selector => {
        if (!nodes.has(selector)) {
            nodes.set(selector, {
                disabled: false, style: {}, value: '', textContent: '', listeners: {},
                addEventListener(event, handler) { this.listeners[event] = handler; },
            });
        }
        return nodes.get(selector);
    };
    const calls = {fetches: [], uploads: [], errors: []};
    const context = vm.createContext({
        $, document: {createElement: element},
        File: class { constructor(parts, name, options) { Object.assign(this, {parts, name, type: options.type}); } },
        URLSearchParams, window: {location: {search: ''}},
        uploadError: $('#uploadError'), uploadMode: 'target',
        showError: (node, message) => calls.errors.push(message),
        fetch: async url => {
            calls.fetches.push(url);
            return {ok: true, blob: async () => `blob:${url}`};
        },
        handleFileUpload: async files => { calls.uploads.push(['main', files]); },
        handlePriceFileUpload: async files => { calls.uploads.push(['price', files]); },
        ...overrides,
    });
    vm.runInContext(section('// ─── Example Data & Results Link ───', '// Custom Price Upload Handling'), context);
    vm.runInContext(section('// Outbound links only for well-formed identifiers', 'async function loadComparison('), context);
    return {context, calls, $};
}

test('load example buttons upload the bundled example files through the normal handlers', async () => {
    const {context, calls, $} = setup();
    context.setupExampleButtons();
    await $('#exampleLoadBtn').listeners.click();
    context.uploadMode = 'affinity';
    vm.runInContext('uploadMode = "affinity"', context);
    await $('#exampleLoadBtn').listeners.click();
    await $('#priceExampleLoadBtn').listeners.click();

    assert.deepEqual(calls.fetches, ['/static/example_targets.xlsx', '/static/example_affinity.xlsx', '/static/example_prices.xlsx']);
    assert.deepEqual(calls.uploads.map(([kind, files]) => [kind, files[0].name, files[0].parts[0]]), [
        ['main', 'example_targets.xlsx', 'blob:/static/example_targets.xlsx'],
        ['main', 'example_affinity.xlsx', 'blob:/static/example_affinity.xlsx'],
        ['price', 'example_prices.xlsx', 'blob:/static/example_prices.xlsx'],
    ]);
    assert.equal(calls.uploads[0][1][0].type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal($('#exampleLoadBtn').disabled, false);
});

test('a failed example download is reported and re-enables the button', async () => {
    const {context, calls, $} = setup({fetch: async () => ({ok: false})});
    context.setupExampleButtons();
    await $('#exampleLoadBtn').listeners.click();
    assert.equal(calls.uploads.length, 0);
    assert.match(calls.errors[0], /Could not load the example file/);
    assert.equal($('#exampleLoadBtn').disabled, false);
});

test('compound identifiers link to ChEMBL and PubChem without HTML injection', () => {
    const {context} = setup();
    const chembl = context.compoundCell('chembl25', 'chembl');
    assert.equal(chembl.children[0].href, 'https://www.ebi.ac.uk/chembl/explore/compound/CHEMBL25');
    assert.equal(chembl.children[0].rel, 'noopener noreferrer');
    assert.equal(chembl.children[0].textContent, 'chembl25');

    const inchikey = context.compoundCell('BSYNRYMUTXBXSQ-UHFFFAOYSA-N', 'inchikey');
    assert.equal(inchikey.children[0].href, 'https://pubchem.ncbi.nlm.nih.gov/#query=BSYNRYMUTXBXSQ-UHFFFAOYSA-N');

    const hostile = context.compoundCell('CHEMBL1"><img src=x onerror=alert(1)>', 'chembl');
    assert.equal(hostile.children.length, 0);
    assert.equal(hostile.textContent, 'CHEMBL1"><img src=x onerror=alert(1)>');

    for (const value of ['', null, 'Unknown']) {
        const cell = context.compoundCell(value, 'chembl');
        assert.equal(cell.children.length, 0);
        assert.equal(cell.textContent, '—');
    }
    assert.equal(context.compoundCell('Aspirin', null).textContent, 'Aspirin');
});

test('expired results links show a notice once', () => {
    const urls = [];
    const {context, $} = setup({
        window: {location: {pathname: '/optimize', search: '?link=expired&view=results'}},
        history: {replaceState: (state, title, url) => urls.push(url)},
    });
    context.setupResultsLink();
    assert.equal($('#expiredLinkNotice').style.display, 'block');
    // The parameter is dropped so a reload of the new session does not repeat the notice.
    assert.deepEqual(urls, ['/optimize?view=results']);
});

test('no notice and no URL change without an expired link', () => {
    const urls = [];
    const {context, $} = setup({history: {replaceState: (state, title, url) => urls.push(url)}});
    context.setupResultsLink();
    assert.notEqual($('#expiredLinkNotice').style.display, 'block');
    assert.deepEqual(urls, []);
});
