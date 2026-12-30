// ==UserScript==
// @name         Yandex Music Like/Dislike Hotkeys
// @namespace    local.yandex-music-hotkeys
// @version      1.1.1
// @description  Control Yandex Music like and dislike actions with global Windows hotkeys.
// @icon         https://icons.duckduckgo.com/ip2/music.yandex.ru.ico
// @match        https://music.yandex.ru/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// ==/UserScript==

(function () {
    'use strict';

    const API_BASE_URL = 'http://127.0.0.1:17863/api';
    const POLL_INTERVAL_MS = 500;
    const BUTTON_RETRY_COUNT = 10;
    const BUTTON_RETRY_DELAY_MS = 150;

    const BUTTON_SELECTORS = [
        {
            like: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_sonata"] button:has(use[*|href="#like_xs"], use[*|href="#liked_xs"])',
            dislike: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_sonata"] button:has(use[*|href="#dislike_xs"], use[*|href="#disliked_xs"])'
        },
        {
            like: 'div[class^="VibePlayerBar"] button:has(use[*|href="#like_xs"], use[*|href="#liked_xs"])',
            dislike: 'div[class^="VibePlayerBar"] button:has(use[*|href="#dislike_xs"], use[*|href="#disliked_xs"])'
        }
    ];

    const TRACK_SELECTORS = [
        {
            track: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_description"] div[class^="Meta_titleContainer"] a > span',
            artist: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_description"] div[class^="SeparatedArtists"]'
        },
        {
            track: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"]',
            artist: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"] > span',
            myVibe_Pause: true
        },
        {
            track: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"]',
            artist: 'div[class^="VibeDynamicArtists"] div[class^="SeparatedArtists"]',
            myVibe_Playing: true
        }
    ];

    let polling = false;
    let commandProcessing = Promise.resolve();
    let lastPollFailure = null;
    let telemetryInProgress = false;
    let nextTelemetryAttempt = 0;
    const telemetryQueue = [];

    function delay(milliseconds) {
        return new Promise(function (resolve) {
            window.setTimeout(resolve, milliseconds);
        });
    }

    function cleanText(value) {
        return (value || '').replace(/\s+/g, ' ').trim();
    }

    function getTrackInfo() {
        for (const selectors of TRACK_SELECTORS) {
            const trackElement = document.querySelector(selectors.track);
            const artistElement = document.querySelector(selectors.artist);

            if (!trackElement || !artistElement) continue;

            let track = cleanText(trackElement.textContent);
            let artist = '';

            if (selectors.myVibe_Pause) {
                const rawArtist = cleanText(artistElement.textContent);

                artist = rawArtist.replace(/\s*[—–-]\s*$/, '').trim();

                if (rawArtist && track.indexOf(rawArtist) === 0) {
                    track = cleanText(track.substring(rawArtist.length));
                }
            } else if (selectors.myVibe_Playing) {
                artist = artistElement.getAttribute('title') || '';
            } else {
                artist = Array.from(artistElement.querySelectorAll('a > span'))
                    .map(function (element) {
                    return cleanText(element.textContent);
                })
                    .filter(Boolean)
                    .join(', ');
            }

            artist = cleanText(artist);

            if (track && artist) {
                return { artist: artist, track: track };
            }
        }

        return null;
    }

    function getTrackSelectorList() {
        return TRACK_SELECTORS.flatMap(function (item) {
            return [item.track, item.artist];
        });
    }

    function findButtons() {
        for (const selectors of BUTTON_SELECTORS) {
            const like = document.querySelector(selectors.like);
            const dislike = document.querySelector(selectors.dislike);
            if (like && dislike) return { like: like, dislike: dislike };
        }
        return null;
    }

    function getButtonSelectorList(action) {
        return BUTTON_SELECTORS.map(function (selectors) { return selectors[action]; });
    }

    function queueTelemetry(eventData) {
        if (telemetryQueue.length < 100) telemetryQueue.push(eventData);
        flushTelemetry();
    }

    function flushTelemetry() {
        if (telemetryInProgress || telemetryQueue.length === 0 || Date.now() < nextTelemetryAttempt) return;

        telemetryInProgress = true;
        GM_xmlhttpRequest({
            method: 'POST',
            url: API_BASE_URL + '/log',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            data: JSON.stringify(telemetryQueue[0]),
            timeout: 2500,
            onload: function (response) {
                if (response.status === 202) {
                    telemetryQueue.shift();
                    nextTelemetryAttempt = 0;
                } else {
                    nextTelemetryAttempt = Date.now() + 3000;
                }
                telemetryInProgress = false;
                if (response.status === 202) flushTelemetry();
            },
            onerror: function () {
                telemetryInProgress = false;
                nextTelemetryAttempt = Date.now() + 3000;
            },
            ontimeout: function () {
                telemetryInProgress = false;
                nextTelemetryAttempt = Date.now() + 3000;
            }
        });
    }

    async function executeAction(action, forced) {
        if (action !== 'like' && action !== 'dislike') return;
        forced = forced === true;

        const trackInfo = getTrackInfo();
        if (!trackInfo) {
            queueTelemetry({
                type: 'track_not_found',
                action: action,
                selectors: getTrackSelectorList()
            });
        }

        for (let attempt = 0; attempt < BUTTON_RETRY_COUNT; attempt += 1) {
            const buttons = findButtons();
            const button = buttons ? buttons[action] : null;

            if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
                // Check the target button immediately before every click. A normal
                // click on an already selected rating would clear that rating.
                if (!forced && button.getAttribute('aria-pressed') === 'true') {
                    queueTelemetry({
                        type: action === 'like' ? 'already_liked' : 'already_disliked',
                        action: action,
                        artist: trackInfo ? trackInfo.artist : '',
                        track: trackInfo ? trackInfo.track : ''
                    });
                    return;
                }

                try {
                    button.click();
                    queueTelemetry({
                        type: forced ? 'force_action_success' : 'action_success',
                        action: action,
                        forced: forced,
                        artist: trackInfo ? trackInfo.artist : '',
                        track: trackInfo ? trackInfo.track : ''
                    });
                    return;
                } catch (error) {
                    queueTelemetry({
                        type: 'button_click_failed',
                        action: action,
                        selectors: getButtonSelectorList(action)
                    });
                    return;
                }
            }

            await delay(BUTTON_RETRY_DELAY_MS);
        }

        queueTelemetry({
            type: 'button_not_found',
            action: action,
            selectors: getButtonSelectorList(action)
        });
    }

    async function processCommands(commands) {
        if (!Array.isArray(commands)) return;
        for (const command of commands) {
            const forced = typeof command === 'string' && command.indexOf('force_') === 0;
            const action = forced ? command.substring('force_'.length) : command;
            await executeAction(action, forced);
        }
    }

    function scheduleNextPoll() {
        window.setTimeout(poll, POLL_INTERVAL_MS);
    }

    function reportPollFailure(reason, eventType, status) {
        const normalizedReason = cleanText(reason) || 'Network error';
        if (lastPollFailure === normalizedReason) return;
        lastPollFailure = normalizedReason;
        if (eventType === 'poll_http_error') {
            queueTelemetry({ type: 'poll_http_error', status: status });
        } else {
            queueTelemetry({ type: 'poll_error', reason: normalizedReason });
        }
    }

    function poll() {
        if (polling) {
            scheduleNextPoll();
            return;
        }

        polling = true;
        const url = API_BASE_URL + '/poll?_=' + Date.now();

        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            timeout: 2500,
            onload: function (response) {
                if (response.status !== 200) {
                    reportPollFailure('HTTP ' + response.status + ' ' + (response.statusText || 'Unknown status'),
                                      'poll_http_error', response.status + ' ' + (response.statusText || 'Unknown status'));
                    polling = false;
                    scheduleNextPoll();
                    return;
                }

                lastPollFailure = null;
                flushTelemetry();
                let commands = [];
                try {
                    const payload = JSON.parse(response.responseText);
                    commands = payload.commands || [];
                } catch (error) {
                    reportPollFailure('Invalid JSON response from local application');
                }

                polling = false;
                scheduleNextPoll();
                commandProcessing = commandProcessing
                    .then(function () { return processCommands(commands); })
                    .catch(function () {
                    queueTelemetry({ type: 'poll_error', reason: 'Command processing failed' });
                });
            },
            onerror: function () {
                reportPollFailure('Network error while polling local application');
                polling = false;
                scheduleNextPoll();
            },
            ontimeout: function () {
                reportPollFailure('Polling request timed out');
                polling = false;
                scheduleNextPoll();
            }
        });
    }

    poll();
}());
