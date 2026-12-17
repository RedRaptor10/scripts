// ==UserScript==
// @name         HTML Element Auto-Scroll
// @namespace    https://tampermonkey.net/
// @version      1.0
// @description  Auto-scroll to a bookmarked HTML element. Primarily used for retaining position of an infinite scroll page.
// @match        example.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ==========================================
    // Configuration
    // ==========================================

    const ALLOWED_WEBSITES = [
        'example.com'
    ];

    const SCROLL_INTERVAL = 300;
    const SCROLL_AMOUNT = Math.floor(window.innerHeight * 0.70);
    const MAX_SEARCH_TIME = 1 * 60 * 1000; // 1 minute

    const STORAGE_KEY = 'infiniteScrollElementBookmarks';

    // ==========================================
    // Website restriction
    // ==========================================

    const currentHost = location.hostname.toLowerCase();

    const isAllowedWebsite = ALLOWED_WEBSITES.some(domain => {
        domain = domain.toLowerCase().trim();

        return currentHost === domain ||
            currentHost.endsWith('.' + domain);
    });

    if (!isAllowedWebsite) return;

    // ==========================================
    // State
    // ==========================================

    let isScrolling = false;
    let isSelecting = false;

    let scrollTimer = null;
    let observer = null;

    let searchStartTime = 0;
    let scrollTicks = 0;

    let scrollContainer = null;
    let hoveredElement = null;

    // ==========================================
    // Storage
    // ==========================================

    function getPageKey() {
        return location.origin + location.pathname;
    }

    function getBookmarks() {
        return GM_getValue(STORAGE_KEY, {});
    }

    function getBookmark() {
        return getBookmarks()[getPageKey()] || null;
    }

    function saveBookmark(bookmark) {
        const bookmarks = getBookmarks();

        // One bookmark per page. New bookmarks replace old ones.
        bookmarks[getPageKey()] = bookmark;

        GM_setValue(STORAGE_KEY, bookmarks);

        updateUI();
    }

    function deleteBookmark() {
        stopScrolling();

        const bookmarks = getBookmarks();

        delete bookmarks[getPageKey()];

        GM_setValue(STORAGE_KEY, bookmarks);

        updateUI();
        updateStatus('Bookmark deleted.');
    }

    // ==========================================
    // Element identification
    // ==========================================

    function normalizeText(text) {
        return (text || '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    function getElementClasses(element) {
        return [...element.classList]
            .filter(className => className !== 'isb-hover')
            .slice(0, 5);
    }

    function buildSelector(element) {
        const classes = getElementClasses(element);

        let selector = element.tagName.toLowerCase();

        if (classes.length) {
            selector += classes
                .map(name => '.' + CSS.escape(name))
                .join('');
        }

        return selector;
    }

    // ==========================================
    // Ancestor identification
    // ==========================================

    function getAncestorPath(element) {
        let parent = element.parentElement;

        while (
            parent &&
            parent !== document.body &&
            parent !== document.documentElement
        ) {
            const attributes = {
                testId: parent.getAttribute('data-testid'),
                test: parent.getAttribute('data-test'),
                qa: parent.getAttribute('data-qa'),
                ariaLabel: parent.getAttribute('aria-label'),
                href: parent.getAttribute('href')
            };

            const hasIdentity =
                attributes.testId ||
                attributes.test ||
                attributes.qa ||
                attributes.ariaLabel ||
                attributes.href;

            if (hasIdentity) {
                // Save the nearest meaningful ancestor only.
                // Do not save arbitrary generated IDs or wrapper elements.
                return [{
                    tagName: parent.tagName.toLowerCase(),
                    attributes
                }];
            }

            parent = parent.parentElement;
        }

        return [];
    }

    function getSavedAncestorIdentities(bookmark) {
        const savedPath = bookmark.ancestorPath || [];

        // Support bookmarks created by previous script versions.
        // Ignore ID-only ancestors because they may be dynamically generated.
        return savedPath.filter(ancestor => {
            const a = ancestor.attributes || {};

            return Boolean(
                a.testId ||
                a.test ||
                a.qa ||
                a.ariaLabel ||
                a.href
            );
        });
    }

    function matchesAncestorPath(element, bookmark) {
        const savedPath = getSavedAncestorIdentities(bookmark);

        if (!savedPath.length) {
            return true;
        }

        let parent = element.parentElement;

        for (const savedAncestor of savedPath) {
            const expected = savedAncestor.attributes || {};
            let found = false;

            // Search outward through the candidate's ancestors.
            // Extra wrapper elements are allowed.
            while (
                parent &&
                parent !== document.body &&
                parent !== document.documentElement
            ) {
                const actual = {
                    testId: parent.getAttribute('data-testid'),
                    test: parent.getAttribute('data-test'),
                    qa: parent.getAttribute('data-qa'),
                    ariaLabel: parent.getAttribute('aria-label'),
                    href: parent.getAttribute('href')
                };

                const checks = [
                    ['testId', expected.testId],
                    ['test', expected.test],
                    ['qa', expected.qa],
                    ['ariaLabel', expected.ariaLabel],
                    ['href', expected.href]
                ];

                let matches = true;

                for (const [key, value] of checks) {
                    if (value && actual[key] !== value) {
                        matches = false;
                        break;
                    }
                }

                if (matches) {
                    found = true;
                    break;
                }

                parent = parent.parentElement;
            }

            if (!found) {
                return false;
            }

            // Continue searching outside the matched ancestor.
            parent = parent.parentElement;
        }

        return true;
    }

    // ==========================================
    // Create bookmark
    // ==========================================

    function createBookmark(element) {
        return {
            selector: buildSelector(element),

            tagName: element.tagName.toLowerCase(),

            id: element.id || null,

            attributes: {
                testId: element.getAttribute('data-testid'),
                test: element.getAttribute('data-test'),
                qa: element.getAttribute('data-qa'),
                ariaLabel: element.getAttribute('aria-label'),
                role: element.getAttribute('role'),
                href: element.getAttribute('href'),
                alt: element.getAttribute('alt'),
                title: element.getAttribute('title'),

                // Useful for videos whose parent does not have
                // a unique identifier.
                poster: element.getAttribute('poster')
            },

            classes: getElementClasses(element),

            // Save the nearest identifiable parent.
            ancestorPath: getAncestorPath(element),

            text: normalizeText(
                element.innerText || element.textContent
            ).substring(0, 200),

            savedAt: new Date().toISOString()
        };
    }

    // ==========================================
    // Element matching
    // ==========================================

    function matchesBookmark(element, bookmark) {
        if (!element || !bookmark) return false;

        if (
            element.tagName.toLowerCase() !== bookmark.tagName
        ) {
            return false;
        }

        const a = bookmark.attributes || {};

        const checks = [
            ['data-testid', a.testId],
            ['data-test', a.test],
            ['data-qa', a.qa],
            ['aria-label', a.ariaLabel],
            ['role', a.role],
            ['href', a.href],
            ['alt', a.alt],
            ['title', a.title],
            ['poster', a.poster]
        ];

        // Compare attributes belonging to the bookmarked element.
        for (const [attribute, expected] of checks) {
            if (
                expected &&
                element.getAttribute(attribute) !== expected
            ) {
                return false;
            }
        }

        if (bookmark.id && element.id !== bookmark.id) {
            return false;
        }

        // Compare the identifying parent.
        if (!matchesAncestorPath(element, bookmark)) {
            return false;
        }

        // Verify saved classes, but do not use them as the
        // primary identifier when an identifying ancestor exists.
        if (
            bookmark.classes?.length &&
            !bookmark.classes.every(name =>
                element.classList.contains(name)
            )
        ) {
            return false;
        }

        // Use text as an additional check when available.
        if (bookmark.text) {
            const currentText = normalizeText(
                element.innerText || element.textContent
            );

            if (!currentText.includes(bookmark.text)) {
                return false;
            }
        }

        return true;
    }

    // ==========================================
    // Find bookmark
    // ==========================================

    function findBookmark(bookmark) {
        if (!bookmark) return null;

        // Search all currently loaded elements of the saved tag.
        // This avoids relying on a potentially outdated CSS selector.
        const elements = document.getElementsByTagName(
            bookmark.tagName
        );

        for (const element of elements) {
            if (matchesBookmark(element, bookmark)) {
                return element;
            }
        }

        return null;
    }

    // ==========================================
    // Scroll container detection
    // ==========================================

    function getPrimaryScrollContainer() {
        const root = document.scrollingElement ||
            document.documentElement;

        const candidates = [root];

        document.querySelectorAll('*').forEach(element => {
            if (element === root) return;
            if (element.closest('#isb-panel, #isb-reopen')) return;

            const style = getComputedStyle(element);

            if (
                style.overflowY === 'auto' ||
                style.overflowY === 'scroll' ||
                style.overflowY === 'overlay'
            ) {
                if (
                    element.scrollHeight >
                    element.clientHeight + 100
                ) {
                    candidates.push(element);
                }
            }
        });

        candidates.sort((a, b) => {
            const rangeA = a.scrollHeight - a.clientHeight;
            const rangeB = b.scrollHeight - b.clientHeight;

            return rangeB - rangeA;
        });

        return candidates[0];
    }

    function scrollDown() {
        if (!scrollContainer) {
            scrollContainer = getPrimaryScrollContainer();
        }

        if (
            scrollContainer === document.scrollingElement ||
            scrollContainer === document.documentElement ||
            scrollContainer === document.body
        ) {
            window.scrollBy({
                top: SCROLL_AMOUNT,
                behavior: 'instant'
            });
        } else if (scrollContainer) {
            scrollContainer.scrollBy({
                top: SCROLL_AMOUNT,
                behavior: 'instant'
            });
        }
    }

    // ==========================================
    // Element selection
    // ==========================================

    function startSelection() {
        if (isScrolling) {
            stopScrolling();
        }

        isSelecting = true;
        document.body.style.cursor = 'crosshair';

        updateStatus(
            'Click an HTML element to save it. Press ESC to cancel.'
        );
    }

    function stopSelection() {
        isSelecting = false;
        document.body.style.cursor = '';

        if (hoveredElement) {
            hoveredElement.classList.remove('isb-hover');
            hoveredElement = null;
        }

        updateStatus('Ready.');
    }

    document.addEventListener('pointerover', event => {
        if (!isSelecting) return;

        const element = event.target;

        if (!(element instanceof Element)) return;
        if (element.closest('#isb-panel, #isb-reopen')) return;

        if (hoveredElement) {
            hoveredElement.classList.remove('isb-hover');
        }

        hoveredElement = element;
        hoveredElement.classList.add('isb-hover');

    }, true);

    document.addEventListener('click', event => {
        if (!isSelecting) return;

        const element = event.target;

        if (!(element instanceof Element)) return;
        if (element.closest('#isb-panel, #isb-reopen')) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        saveBookmark(createBookmark(element));

        stopSelection();

    }, true);

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && isSelecting) {
            stopSelection();
        }

        if (event.key === 'Escape' && isScrolling) {
            stopScrolling();
        }

    }, true);

    // ==========================================
    // Auto-scroll
    // ==========================================

    function stopScrolling() {
        isScrolling = false;

        clearTimeout(scrollTimer);
        scrollTimer = null;

        if (observer) {
            observer.disconnect();
            observer = null;
        }

        scrollContainer = null;
    }

    function finishSearch(element) {
        stopScrolling();

        element.scrollIntoView({
            behavior: 'smooth',
            block: 'center'
        });

        // No notification or highlight when found.
        updateStatus('');
    }

    function checkForBookmark() {
        if (!isScrolling) return false;

        const bookmark = getBookmark();

        if (!bookmark) {
            stopScrolling();
            return false;
        }

        const element = findBookmark(bookmark);

        if (element) {
            finishSearch(element);
            return true;
        }

        return false;
    }

    function startScrolling() {
        const bookmark = getBookmark();

        if (!bookmark) {
            updateStatus('No bookmark saved for this page.');
            return;
        }

        if (isScrolling) {
            stopScrolling();
        }

        isScrolling = true;

        searchStartTime = Date.now();
        scrollTicks = 0;

        scrollContainer = getPrimaryScrollContainer();

        updateStatus('Searching for bookmark...');

        if (checkForBookmark()) return;

        observer = new MutationObserver(() => {
            if (!isScrolling) return;

            checkForBookmark();
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true
        });

        function scrollLoop() {
            if (!isScrolling) return;

            if (
                Date.now() - searchStartTime >
                MAX_SEARCH_TIME
            ) {
                stopScrolling();
                updateStatus('Search timed out.');
                return;
            }

            if (checkForBookmark()) return;

            scrollTicks++;

            if (scrollTicks % 20 === 0) {
                scrollContainer = getPrimaryScrollContainer();
            }

            scrollDown();

            if (checkForBookmark()) return;

            scrollTimer = setTimeout(
                scrollLoop,
                SCROLL_INTERVAL
            );
        }

        scrollLoop();
    }

    // ==========================================
    // UI
    // ==========================================

    GM_addStyle(`
        #isb-panel {
            position: fixed;
            right: 20px;
            bottom: 20px;
            width: 280px;
            z-index: 2147483647;
            background: #202124;
            color: white;
            border: 1px solid #555;
            border-radius: 10px;
            padding: 14px;
            font-family: Arial, sans-serif;
            font-size: 13px;
            box-shadow: 0 4px 15px rgba(0,0,0,.4);
        }

        #isb-panel button {
            cursor: pointer;
            border: none;
            border-radius: 5px;
            padding: 8px 10px;
            margin: 3px;
            background: #3c78d8;
            color: white;
            font-size: 12px;
        }

        #isb-panel button:hover {
            filter: brightness(1.2);
        }

        #isb-panel button:disabled {
            opacity: .4;
            cursor: not-allowed;
        }

        #isb-panel .isb-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 10px;
        }

        #isb-panel .isb-status {
            margin-top: 10px;
            color: #9fc5ff;
            line-height: 1.4;
        }

        #isb-panel .isb-bookmark {
            margin-top: 10px;
            padding: 8px;
            background: #303134;
            border-radius: 5px;
            overflow-wrap: anywhere;
        }

        #isb-panel .isb-close {
            background: transparent;
            font-size: 18px;
        }

        #isb-panel .isb-delete {
            background: #a33;
        }

        .isb-hover {
            outline: 3px solid #2196f3 !important;
            outline-offset: 2px !important;
            cursor: crosshair !important;
        }
    `);

    const panel = document.createElement('div');

    panel.id = 'isb-panel';

    panel.innerHTML = `
        <div class="isb-header">
            <strong>Element Bookmark</strong>
            <button class="isb-close" id="isb-close">−</button>
        </div>

        <div>
            <button id="isb-save">Save / Replace Bookmark</button>
            <button id="isb-go">Go to Bookmark</button>
            <button class="isb-delete" id="isb-delete">Delete Bookmark</button>
            <button id="isb-stop">Stop Scrolling</button>
        </div>

        <div class="isb-bookmark" id="isb-bookmark"></div>

        <div class="isb-status" id="isb-status">
            Ready.
        </div>
    `;

    document.body.appendChild(panel);

    // ==========================================
    // UI functions
    // ==========================================

    function updateStatus(message) {
        const status = document.getElementById('isb-status');

        if (status) {
            status.textContent = message;
        }
    }

    function updateUI() {
        const bookmark = getBookmark();

        const display = document.getElementById('isb-bookmark');
        const goButton = document.getElementById('isb-go');
        const deleteButton = document.getElementById('isb-delete');

        if (!display || !goButton || !deleteButton) return;

        display.textContent = bookmark
            ? `Saved element: <${bookmark.tagName}>`
            : 'No bookmark saved.';

        goButton.disabled = !bookmark;
        deleteButton.disabled = !bookmark;
    }

    document.getElementById('isb-save')
        .addEventListener('click', startSelection);

    document.getElementById('isb-go')
        .addEventListener('click', startScrolling);

    document.getElementById('isb-delete')
        .addEventListener('click', deleteBookmark);

    document.getElementById('isb-stop')
        .addEventListener('click', stopScrolling);

    document.getElementById('isb-close')
        .addEventListener('click', () => {
            stopScrolling();
            stopSelection();

            panel.style.display = 'none';

            const reopen = document.createElement('button');

            reopen.id = 'isb-reopen';
            reopen.textContent = 'Element Bookmark';

            reopen.style.cssText = `
                position: fixed;
                right: 20px;
                bottom: 20px;
                z-index: 2147483647;
                cursor: pointer;
                padding: 10px;
            `;

            reopen.addEventListener('click', () => {
                panel.style.display = 'block';
                reopen.remove();
            });

            document.body.appendChild(reopen);
        });

    updateUI();

})();
