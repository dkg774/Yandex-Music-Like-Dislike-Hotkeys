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

    // Each scenario owns its selectors and parser: add or remove one whole object.
    // Order defines priority; the first complete result wins.
    // parse() returns { artist, track } or null to try the next scenario.
    // getTrackInfo() handles the final text cleanup and rejects empty fields.
    const TRACK_SCENARIOS = [
        {
            id: 'standard-player',
            track: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_description"] div[class^="Meta_titleContainer"] a > span',
            artist: 'div[class^="PlayerBarDesktopWithBackgroundProgressBar_description"] div[class^="SeparatedArtists"]',
            parse(trackElement, artistElement) {
                const artist = Array.from(artistElement.querySelectorAll('a > span'))
                    .map(function (element) {
                        return cleanText(element.textContent);
                    })
                    .filter(Boolean)
                    .join(', ');

                return { artist: artist, track: trackElement.textContent };
            }
        },
        {
            id: 'vibe-paused',
            track: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"]',
            artist: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"] > span',
            parse(trackElement, artistElement) {
                let track = cleanText(trackElement.textContent);
                const rawArtist = cleanText(artistElement.textContent);
                const artist = rawArtist.replace(/\s*[—–-]\s*$/, '').trim();

                // Remove the original prefix, including its separator, from the title.
                if (rawArtist && track.indexOf(rawArtist) === 0) {
                    track = track.substring(rawArtist.length);
                }

                return { artist: artist, track: track };
            }
        },
        {
            id: 'vibe-playing',
            track: 'div[class*="VibePlayerbarTimecodeContent_trackName"] div[class*="VibePlayerbarTrackName_trackNameText"]',
            artist: 'div[class^="VibeDynamicArtists"] div[class^="SeparatedArtists"]',
            parse(trackElement, artistElement) {
                return {
                    artist: artistElement.getAttribute('title') || '',
                    track: trackElement.textContent
                };
            }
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
        for (const scenario of TRACK_SCENARIOS) {
            const trackElement = document.querySelector(scenario.track);
            const artistElement = document.querySelector(scenario.artist);

            if (!trackElement || !artistElement) continue;

            const info = scenario.parse(trackElement, artistElement);
            if (!info) continue;

            const track = cleanText(info.track);
            const artist = cleanText(info.artist);

            if (track && artist) {
                return { artist: artist, track: track };
            }
        }

        return null;
    }

    function getTrackSelectorList() {
        return TRACK_SCENARIOS.flatMap(function (item) {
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
