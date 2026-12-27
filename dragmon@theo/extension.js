import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const POLL_INTERVAL_MS = 50;
const ZONE_MARGIN = 16;
const ZONE_GAP = 14;
const FADE_MS = 140;
const DROP_DELAY_MS = 80;
const DROP_RETRY_MS = 120;
const DROP_RETRY_LIMIT = 4;
const HIT_SLOP = 8;
const ANCHOR_GAP = 36;
const BUTTON_SIZE = 132;
const SPAN_WIDTH = BUTTON_SIZE * 2 + ZONE_GAP;
const OBSIDIAN_APP_ID = 'obsidian.desktop';
const TOUCH_TAP_SLOP = 24;
const TOUCH_DOUBLE_TAP_DISTANCE = 64;
const DOUBLE_TAP_TIME_MS = 400;
const OBSIDIAN_LAUNCH_COOLDOWN_MS = 600;
const OBSIDIAN_PLACE_DELAY_MS = 80;
const OBSIDIAN_PLACE_RETRY_MS = 150;
const OBSIDIAN_PLACE_RETRY_LIMIT = 30;

const GRAB_TYPE_MASK = 0x3;
const GRAB_DIR_MASK = 0xf000;
const GRAB_KEYBOARD_FLAG = 0x0100;

function grabOpNumber(op) {
    const value = Number(op);
    return Number.isFinite(value) ? value : NaN;
}

function isPointerMoveOp(op) {
    const value = grabOpNumber(op);
    if (!Number.isFinite(value))
        return false;

    if (value === Meta.GrabOp.MOVING)
        return true;

    // Mutter packs window grab ops as type + flags. Pointer moves keep the
    // MOVING type, leave the NSEW direction bits clear, and are not keyboard.
    const isWindowType = (value & GRAB_TYPE_MASK) === Meta.GrabOp.MOVING;
    const isResize = (value & GRAB_DIR_MASK) !== 0;
    const isKeyboard = (value & GRAB_KEYBOARD_FLAG) !== 0;
    if (isWindowType && !isResize && !isKeyboard) {
        log(`[dragmon] grab op ${value} matched move via flag bits (MOVING=${Meta.GrabOp.MOVING})`);
        return true;
    }

    return false;
}

function monitorsSortedByY(monitors) {
    return [...monitors].sort((a, b) => a.y - b.y || a.x - b.x || a.index - b.index);
}

function displayNumberForMonitor(monitors, monitorIndex) {
    const sorted = monitorsSortedByY(monitors);
    const rank = sorted.findIndex(monitor => monitor.index === monitorIndex);
    return rank >= 0 ? rank + 1 : monitorIndex + 1;
}

function monitorByIndex(monitors, monitorIndex) {
    return monitors.find(monitor => monitor.index === monitorIndex) ?? monitors[monitorIndex] ?? null;
}

function actorStageBox(actor) {
    // Hit-test the coordinates we actually placed the zone at. Actor x/y and
    // transformed positions can stay 0,0 for chrome widgets even while the
    // box is painted on the monitor edge.
    if (actor._dropRect)
        return actor._dropRect;

    return {
        x: actor.x,
        y: actor.y,
        width: actor.width,
        height: actor.height,
    };
}

function pointerOverBox(pointerX, pointerY, box) {
    if (![pointerX, pointerY, box.x, box.y, box.width, box.height].every(Number.isFinite))
        return false;
    if (box.width <= 0 || box.height <= 0)
        return false;

    return pointerX >= box.x - HIT_SLOP &&
        pointerX < box.x + box.width + HIT_SLOP &&
        pointerY >= box.y - HIT_SLOP &&
        pointerY < box.y + box.height + HIT_SLOP;
}

function prefersReducedMotion() {
    try {
        const settings = St.Settings.get();
        const value = settings.reduced_motion ?? settings.reducedMotion;
        return value === St.ReducedMotion.REDUCE;
    } catch (error) {
        console.error(`[dragmon] reduced-motion lookup failed: ${error}`);
        return false;
    }
}

export default class DragMonitorSwitchExtension extends Extension {
    enable() {
        this._settings = null;
        this._settingsChangedId = 0;
        this._grabBeginId = 0;
        this._grabEndId = 0;
        this._monitorsChangedId = 0;
        this._capturedEventId = 0;
        this._pollId = 0;
        this._fadeOutId = 0;
        this._idleIds = new Set();
        this._zones = [];
        this._fadingZones = [];
        this._dragWindow = null;
        this._dragSprite = null;
        this._anchorPoint = null;
        this._sourceMonitor = -1;
        this._hoveredZone = null;
        this._loggedUnmatchedOp = false;
        this._seenMoveMatch = false;
        this._resetDesktopTapState();

        try {
            this._settings = this.getSettings();
            this._settingsChangedId = this._settings.connect('changed',
                () => this._onSettingsChanged());
            this._grabBeginId = global.display.connect('grab-op-begin',
                (_display, window, op, sprite) => this._onGrabBegin(window, op, sprite));
            this._grabEndId = global.display.connect('grab-op-end',
                (_display, window, op) => this._onGrabEnd(window, op));
            this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
                () => this._onMonitorsChanged());
            this._capturedEventId = global.stage.connect('captured-event',
                (_stage, event) => this._onCapturedEvent(event));
        } catch (error) {
            console.error(`[dragmon] failed to enable: ${error}`);
            this.disable();
        }
    }

    disable() {
        try {
            this._disconnectSignals();
            this._removeSources();
            this._destroyAllZones();
        } catch (error) {
            console.error(`[dragmon] failed to disable cleanly: ${error}`);
        }

        this._settings = null;
        this._dragWindow = null;
        this._dragSprite = null;
        this._anchorPoint = null;
        this._sourceMonitor = -1;
        this._hoveredZone = null;
        this._idleIds = new Set();
        this._zones = [];
        this._fadingZones = [];
        this._resetDesktopTapState();
    }

    _disconnectSignals() {
        if (this._grabBeginId) {
            global.display.disconnect(this._grabBeginId);
            this._grabBeginId = 0;
        }
        if (this._grabEndId) {
            global.display.disconnect(this._grabEndId);
            this._grabEndId = 0;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }
        if (this._settings && this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
    }

    _removeSources() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._fadeOutId) {
            GLib.source_remove(this._fadeOutId);
            this._fadeOutId = 0;
        }
        if (this._idleIds) {
            for (const id of this._idleIds)
                GLib.source_remove(id);
            this._idleIds.clear();
        }
    }

    _onSettingsChanged() {
        try {
            if (!this._dragWindow)
                return;
            const monitors = Main.layoutManager.monitors ?? [];
            if (monitors.length < 2)
                return;
            this._showZones(monitors, this._sourceMonitor);
        } catch (error) {
            console.error(`[dragmon] settings change failed: ${error}`);
        }
    }

    _grabPoint() {
        if (this._dragSprite) {
            try {
                const coords = this._dragSprite.get_coords();
                if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y))
                    return [coords.x, coords.y];
            } catch (error) {
                console.error(`[dragmon] sprite coords lookup failed: ${error}`);
            }
        }

        const [x, y] = global.get_pointer();
        return [x, y];
    }

    _onGrabBegin(window, op, sprite) {
        try {
            this._cleanupDrag();

            const monitors = Main.layoutManager.monitors ?? [];
            if (monitors.length < 2 || !window)
                return;

            if (!isPointerMoveOp(op)) {
                if (!this._seenMoveMatch) {
                    log(`[dragmon] grab-op-begin ignored op=${grabOpNumber(op)} MOVING=${Meta.GrabOp.MOVING} KEYBOARD_MOVING=${Meta.GrabOp.KEYBOARD_MOVING}`);
                    this._loggedUnmatchedOp = true;
                }
                return;
            }

            this._seenMoveMatch = true;
            this._dragWindow = window;
            this._dragSprite = sprite ?? null;
            this._anchorPoint = this._grabPoint();
            this._sourceMonitor = this._windowMonitorIndex(window, monitors);
            this._showZones(monitors, this._sourceMonitor);
            this._startPoll();
        } catch (error) {
            console.error(`[dragmon] grab-op-begin failed: ${error}`);
            this._cleanupDrag();
        }
    }

    _onGrabEnd(_window, _op) {
        try {
            if (!this._dragWindow)
                return;

            this._pollPointer();
            const hovered = this._hoveredZone;
            const dragWindow = this._dragWindow;
            const sourceMonitor = this._sourceMonitor;

            this._stopPoll();

            const targetMonitor = hovered?.monitorIndex;
            const action = hovered?.action ?? 'move';
            this._hideZones();

            if (dragWindow && hovered) {
                log(`[dragmon] drop action=${action} target=${targetMonitor} source=${sourceMonitor}`);
                this._queueDropAction(dragWindow, targetMonitor, action, sourceMonitor);
            } else {
                const [grabX, grabY] = this._grabPoint();
                const [pointerX, pointerY] = global.get_pointer();
                const boxes = this._zones.concat(this._fadingZones).map(zone => {
                    const box = actorStageBox(zone);
                    return `${zone.child?.get_text?.() ?? '?'}@${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`;
                });
                log(`[dragmon] grab ended with no drop zone under the pointer grab=${Math.round(grabX)},${Math.round(grabY)} pointer=${pointerX},${pointerY} zones=${boxes.join(' | ') || 'none'}`);
            }
        } catch (error) {
            console.error(`[dragmon] grab-op-end failed: ${error}`);
            this._cleanupDrag();
        } finally {
            this._dragWindow = null;
            this._dragSprite = null;
            this._anchorPoint = null;
            this._hoveredZone = null;
            this._sourceMonitor = -1;
        }
    }

    _onMonitorsChanged() {
        try {
            if (!this._dragWindow)
                return;

            const monitors = Main.layoutManager.monitors ?? [];
            if (monitors.length < 2) {
                this._cleanupDrag();
                return;
            }

            this._sourceMonitor = this._windowMonitorIndex(this._dragWindow, monitors);
            this._showZones(monitors, this._sourceMonitor);
        } catch (error) {
            console.error(`[dragmon] monitors-changed failed: ${error}`);
        }
    }

    _windowMonitorIndex(window, monitors) {
        try {
            const index = window.get_monitor();
            if (index >= 0)
                return index;
        } catch (error) {
            console.error(`[dragmon] get_monitor failed: ${error}`);
        }

        try {
            const [x, y] = this._grabPoint();
            const hit = monitors.find(monitor =>
                x >= monitor.x && x < monitor.x + monitor.width &&
                y >= monitor.y && y < monitor.y + monitor.height);
            if (hit)
                return hit.index;
        } catch (error) {
            console.error(`[dragmon] pointer monitor lookup failed: ${error}`);
        }

        return monitors[0]?.index ?? 0;
    }

    _showZones(monitors, sourceMonitor) {
        this._destroyAllZones();

        const source = monitorByIndex(monitors, sourceMonitor);
        if (!source)
            return;

        for (const monitor of monitorsSortedByY(monitors)) {
            const displayNumber = displayNumberForMonitor(monitors, monitor.index);
            this._zones.push(this._createZone({
                label: `${displayNumber}`,
                monitorIndex: monitor.index,
                action: 'maximize',
            }));
        }

        this._zones.push(this._createZone({
            label: 'both',
            monitorIndex: -1,
            action: 'span',
            width: SPAN_WIDTH,
            height: BUTTON_SIZE,
            styleClass: 'dragmon-zone dragmon-zone-span',
        }));

        this._placeZones(source);
        this._fadeZonesIn();
    }

    _createZone({label, monitorIndex, action, width = BUTTON_SIZE, height = BUTTON_SIZE, styleClass = 'dragmon-zone'}) {
        const zone = new St.Bin({
            style_class: styleClass,
            reactive: true,
            track_hover: false,
            opacity: 0,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Label({
                text: label,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });

        zone.set_size(width, height);
        zone.monitorIndex = monitorIndex;
        zone.action = action;
        zone.zoneWidth = width;
        zone.zoneHeight = height;
        zone._dragmonDestroyed = false;

        Main.layoutManager.addTopChrome(zone, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        return zone;
    }

    _placeZones(sourceMonitor) {
        if (!this._zones.length)
            return;

        const squares = this._zones.filter(zone => zone.action !== 'span');
        const span = this._zones.find(zone => zone.action === 'span');
        const rowWidth = squares.reduce((sum, zone) => sum + zone.zoneWidth, 0) +
            ZONE_GAP * Math.max(squares.length - 1, 0);
        const totalWidth = Math.max(rowWidth, span?.zoneWidth ?? 0);
        const totalHeight = BUTTON_SIZE + (span ? ZONE_GAP + span.zoneHeight : 0);

        const [anchorX, anchorY] = this._anchorPoint ?? this._grabPoint();
        let x = Math.round(anchorX - totalWidth / 2);
        let y = Math.round(anchorY + ANCHOR_GAP);

        const minX = sourceMonitor.x + ZONE_MARGIN;
        const maxX = sourceMonitor.x + sourceMonitor.width - totalWidth - ZONE_MARGIN;
        const minY = sourceMonitor.y + ZONE_MARGIN;
        const maxY = sourceMonitor.y + sourceMonitor.height - totalHeight - ZONE_MARGIN;
        x = Math.round(Math.min(Math.max(x, minX), Math.max(minX, maxX)));
        y = Math.round(Math.min(Math.max(y, minY), Math.max(minY, maxY)));

        let squareX = x;
        for (const zone of squares) {
            zone.set_size(zone.zoneWidth, zone.zoneHeight);
            zone.set_position(squareX, y);
            zone._dropRect = {x: squareX, y, width: zone.zoneWidth, height: zone.zoneHeight};
            squareX += zone.zoneWidth + ZONE_GAP;
        }

        if (span) {
            const spanY = y + BUTTON_SIZE + ZONE_GAP;
            span.set_size(span.zoneWidth, span.zoneHeight);
            span.set_position(x, spanY);
            span._dropRect = {x, y: spanY, width: span.zoneWidth, height: span.zoneHeight};
        }
    }

    _fadeZonesIn() {
        const reduceMotion = prefersReducedMotion();
        for (const zone of this._zones) {
            try {
                if (reduceMotion) {
                    zone.opacity = 255;
                    continue;
                }
                zone.ease({
                    opacity: 255,
                    duration: FADE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } catch (error) {
                zone.opacity = 255;
                console.error(`[dragmon] fade-in failed: ${error}`);
            }
        }
    }

    _startPoll() {
        this._stopPoll();
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, () => {
            try {
                this._pollPointer();
            } catch (error) {
                console.error(`[dragmon] pointer poll failed: ${error}`);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _pollPointer() {
        if (!this._zones.length)
            return;

        const [pointerX, pointerY] = this._grabPoint();
        let hovered = null;

        for (const zone of this._zones) {
            const box = actorStageBox(zone);
            const inside = pointerOverBox(pointerX, pointerY, box);

            if (inside) {
                hovered = zone;
                zone.add_style_pseudo_class('hover');
            } else {
                zone.remove_style_pseudo_class('hover');
            }
        }

        this._hoveredZone = hovered;
    }

    _queueDropAction(window, targetMonitor, action, sourceMonitor) {
        const runAttempt = tries => {
            const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                tries === 0 ? DROP_DELAY_MS : DROP_RETRY_MS, () => {
                    this._idleIds.delete(timeoutId);
                    try {
                        this._applyDropAction(window, targetMonitor, action, sourceMonitor);
                        const done = action === 'span'
                            ? this._windowSpansBothScreens(window)
                            : window.get_monitor() === targetMonitor && this._windowIsMaximized(window);
                        if (!done && tries + 1 < DROP_RETRY_LIMIT)
                            runAttempt(tries + 1);
                    } catch (error) {
                        console.error(`[dragmon] drop action failed: ${error}`);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            this._idleIds.add(timeoutId);
        };

        // Wait until Mutter finishes placing the window after the grab.
        const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleIds.delete(idleId);
            runAttempt(0);
            return GLib.SOURCE_REMOVE;
        });
        this._idleIds.add(idleId);
    }

    _applyDropAction(window, targetMonitor, action, sourceMonitor) {
        if (!window)
            return;

        if (action === 'span') {
            this._spanWindowAcrossScreens(window);
            return;
        }

        this._moveWindowToMonitor(window, targetMonitor);
    }

    _bothScreensRect() {
        const monitors = Main.layoutManager.monitors ?? [];
        let x1 = Infinity;
        let y1 = Infinity;
        let x2 = -Infinity;
        let y2 = -Infinity;

        for (const monitor of monitors) {
            let area = monitor;
            try {
                area = Main.layoutManager.getWorkAreaForMonitor(monitor.index) ?? monitor;
            } catch (error) {
                console.error(`[dragmon] work area lookup failed: ${error}`);
            }
            x1 = Math.min(x1, area.x);
            y1 = Math.min(y1, area.y);
            x2 = Math.max(x2, area.x + area.width);
            y2 = Math.max(y2, area.y + area.height);
        }

        if (![x1, y1, x2, y2].every(Number.isFinite) || x2 <= x1 || y2 <= y1)
            return null;

        return {
            x: Math.round(x1),
            y: Math.round(y1),
            width: Math.round(x2 - x1),
            height: Math.round(y2 - y1),
        };
    }

    _windowSpansBothScreens(window) {
        const span = this._bothScreensRect();
        if (!window || !span)
            return false;

        try {
            const rect = window.get_frame_rect();
            return rect.width >= span.width - 16 && rect.height >= span.height - 16;
        } catch (error) {
            console.error(`[dragmon] span check failed: ${error}`);
            return false;
        }
    }

    _spanWindowAcrossScreens(window) {
        const span = this._bothScreensRect();
        if (!window || !span)
            return;

        if (this._windowIsMaximized(window))
            window.unmaximize();

        window.move_resize_frame(true, span.x, span.y, span.width, span.height);
    }

    _windowIsMaximized(window) {
        try {
            if (typeof window.is_maximized === 'function')
                return window.is_maximized();
        } catch (_error) {
            // Fall through to the older maximized flags.
        }
        return Boolean(window.maximized_horizontally || window.maximized_vertically);
    }

    _moveWindowToMonitor(window, targetMonitor) {
        if (!window)
            return;

        if (window.get_monitor() === targetMonitor) {
            if (!this._windowIsMaximized(window))
                window.maximize();
            return;
        }

        if (this._windowIsMaximized(window))
            window.unmaximize();

        window.move_to_monitor(targetMonitor);
        window.maximize();
    }

    _hideZones() {
        if (!this._zones.length)
            return;

        const zones = this._zones;
        this._zones = [];
        this._hoveredZone = null;
        this._fadingZones.push(...zones);

        if (prefersReducedMotion()) {
            this._destroyZoneList(zones);
            return;
        }

        let remaining = zones.length;
        const finishOne = () => {
            remaining -= 1;
            if (remaining <= 0)
                this._destroyZoneList(zones);
        };

        for (const zone of zones) {
            try {
                zone.ease({
                    opacity: 0,
                    duration: FADE_MS,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: finishOne,
                });
            } catch (error) {
                console.error(`[dragmon] fade-out failed: ${error}`);
                finishOne();
            }
        }

        if (this._fadeOutId)
            GLib.source_remove(this._fadeOutId);
        this._fadeOutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FADE_MS + 80, () => {
            this._fadeOutId = 0;
            this._destroyZoneList(zones);
            return GLib.SOURCE_REMOVE;
        });
    }

    _destroyZoneList(zones) {
        for (const zone of zones)
            this._destroyZone(zone);
        this._fadingZones = this._fadingZones.filter(zone => !zone._dragmonDestroyed);
    }

    _destroyZone(zone) {
        if (!zone || zone._dragmonDestroyed)
            return;

        zone._dragmonDestroyed = true;
        try {
            zone.remove_all_transitions();
            if (zone.get_parent())
                Main.layoutManager.removeChrome(zone);
            zone.destroy();
        } catch (error) {
            console.error(`[dragmon] destroy zone failed: ${error}`);
        }
    }

    _destroyAllZones() {
        if (this._fadeOutId) {
            GLib.source_remove(this._fadeOutId);
            this._fadeOutId = 0;
        }

        const zones = [...this._zones, ...this._fadingZones];
        this._zones = [];
        this._fadingZones = [];
        this._hoveredZone = null;
        this._destroyZoneList(zones);
    }

    _cleanupDrag() {
        this._stopPoll();
        this._destroyAllZones();
        this._dragWindow = null;
        this._dragSprite = null;
        this._anchorPoint = null;
        this._hoveredZone = null;
        this._sourceMonitor = -1;
    }

    _resetDesktopTapState() {
        this._touchCount = 0;
        this._touchStart = null;
        this._touchMoved = false;
        this._multiTouch = false;
        this._pointerPress = null;
        this._lastDesktopTap = null;
        this._lastObsidianLaunch = 0;
        this._lastTouchEventTime = 0;
    }

    _onCapturedEvent(event) {
        try {
            this._handleCapturedEvent(event);
        } catch (error) {
            console.error(`[dragmon] captured-event failed: ${error}`);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _handleCapturedEvent(event) {
        const type = event.type();

        if (type === Clutter.EventType.TOUCH_BEGIN ||
            type === Clutter.EventType.TOUCH_UPDATE ||
            type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL)
            this._lastTouchEventTime = GLib.get_monotonic_time() / 1000;

        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._onTouchBegin(event);
            return;
        }
        if (type === Clutter.EventType.TOUCH_UPDATE) {
            this._onTouchUpdate(event);
            return;
        }
        if (type === Clutter.EventType.TOUCH_END) {
            this._onTouchEnd(event);
            return;
        }
        if (type === Clutter.EventType.TOUCH_CANCEL) {
            this._resetTouchTracking();
            return;
        }
        if (type === Clutter.EventType.BUTTON_PRESS) {
            this._onPointerPress(event);
            return;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE)
            this._onPointerRelease(event);
    }

    _onTouchBegin(event) {
        this._touchCount += 1;
        if (this._touchCount === 1) {
            this._touchStart = this._eventPoint(event);
            this._touchMoved = false;
            this._multiTouch = false;
            return;
        }
        this._multiTouch = true;
        this._lastDesktopTap = null;
    }

    _onTouchUpdate(event) {
        if (!this._touchStart || this._touchMoved)
            return;

        const point = this._eventPoint(event);
        if (!point)
            return;

        if (this._pointDistance(this._touchStart, point) > TOUCH_TAP_SLOP)
            this._touchMoved = true;
    }

    _onTouchEnd(event) {
        const start = this._touchStart;
        const moved = this._touchMoved;
        const multiTouch = this._multiTouch;
        this._touchCount = Math.max(0, this._touchCount - 1);

        if (this._touchCount > 0)
            return;

        this._resetTouchTracking();

        if (multiTouch || moved || !start)
            return;

        const point = this._eventPoint(event) ?? start;
        this._handleDesktopTap(point, true);
    }

    _resetTouchTracking() {
        this._touchCount = 0;
        this._touchStart = null;
        this._touchMoved = false;
        this._multiTouch = false;
    }

    _onPointerPress(event) {
        if (!this._isPrimaryPointerEvent(event))
            return;
        this._pointerPress = this._eventPoint(event);
    }

    _onPointerRelease(event) {
        if (!this._isPrimaryPointerEvent(event))
            return;

        const press = this._pointerPress;
        this._pointerPress = null;
        const point = this._eventPoint(event);
        if (!press || !point)
            return;

        const slop = this._doubleClickDistance();
        if (this._pointDistance(press, point) > slop)
            return;

        this._handleDesktopTap(point, false);
    }

    _isPrimaryPointerEvent(event) {
        const now = GLib.get_monotonic_time() / 1000;
        if (this._touchCount > 0 || now - this._lastTouchEventTime < 500)
            return false;

        try {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return false;
        } catch (_error) {
            return false;
        }

        try {
            const device = event.get_source_device();
            if (device?.get_device_type() === Clutter.InputDeviceType.TOUCHSCREEN_DEVICE)
                return false;
        } catch (error) {
            console.error(`[dragmon] pointer device lookup failed: ${error}`);
        }

        return true;
    }

    _handleDesktopTap(point, fromTouch) {
        if (!point || !this._bothMonitorsOn() || !this._shellReadyForDesktopTap())
            return;
        if (this._dragWindow)
            return;
        if (!this._isDesktopPoint(point.x, point.y)) {
            this._lastDesktopTap = null;
            return;
        }

        const now = GLib.get_monotonic_time() / 1000;
        const last = this._lastDesktopTap;
        const timeLimit = this._doubleTapTimeMs(fromTouch);
        const distanceLimit = fromTouch
            ? TOUCH_DOUBLE_TAP_DISTANCE
            : this._doubleClickDistance();

        if (last &&
            now - last.time <= timeLimit &&
            this._pointDistance(last, point) <= distanceLimit) {
            this._lastDesktopTap = null;
            this._openObsidian();
            return;
        }

        this._lastDesktopTap = {x: point.x, y: point.y, time: now};
    }

    _bothMonitorsOn() {
        return (Main.layoutManager.monitors ?? []).length >= 2;
    }

    _shellReadyForDesktopTap() {
        if (Main.overview?.visible)
            return false;
        if (Main.screenShield?.locked)
            return false;
        if (Main.modalCount > 0)
            return false;
        return true;
    }

    _isDesktopPoint(x, y) {
        if (!Number.isFinite(x) || !Number.isFinite(y))
            return false;

        try {
            const actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (this._actorIsBackground(actor))
                return true;
        } catch (error) {
            console.error(`[dragmon] desktop pick failed: ${error}`);
        }

        return this._pointIsUncoveredDesktop(x, y);
    }

    _actorIsBackground(actor) {
        let current = actor;
        while (current) {
            if (current instanceof Meta.BackgroundActor)
                return true;
            current = current.get_parent();
        }
        return false;
    }

    _pointIsUncoveredDesktop(x, y) {
        const panelBox = Main.layoutManager.panelBox;
        if (panelBox) {
            const [panelX, panelY] = panelBox.get_transformed_position();
            const [panelWidth, panelHeight] = panelBox.get_transformed_size();
            if (x >= panelX && x < panelX + panelWidth &&
                y >= panelY && y < panelY + panelHeight)
                return false;
        }

        try {
            for (const actor of global.get_window_actors()) {
                const window = actor.meta_window;
                if (!window || window.minimized || !window.showing_on_its_workspace())
                    continue;
                const rect = window.get_frame_rect();
                if (x >= rect.x && x < rect.x + rect.width &&
                    y >= rect.y && y < rect.y + rect.height)
                    return false;
            }
        } catch (error) {
            console.error(`[dragmon] desktop window hit-test failed: ${error}`);
            return false;
        }

        return true;
    }

    _openObsidian() {
        const now = GLib.get_monotonic_time() / 1000;
        if (now - this._lastObsidianLaunch < OBSIDIAN_LAUNCH_COOLDOWN_MS)
            return;
        this._lastObsidianLaunch = now;

        try {
            const app = Shell.AppSystem.get_default().lookup_app(OBSIDIAN_APP_ID);
            if (!app) {
                console.error(`[dragmon] ${OBSIDIAN_APP_ID} was not found`);
                return;
            }
            const previousIds = new Set(this._obsidianWindows(app).map(window => this._windowId(window)));
            app.activate();
            this._queueObsidianOnBottomMonitor(app, previousIds);
            log('[dragmon] opened Obsidian from desktop double-tap');
        } catch (error) {
            console.error(`[dragmon] failed to open Obsidian: ${error}`);
        }
    }

    _bottomMonitorIndex() {
        const monitors = Main.layoutManager.monitors ?? [];
        const sorted = monitorsSortedByY(monitors);
        return sorted[sorted.length - 1]?.index ?? -1;
    }

    _obsidianWindows(app) {
        try {
            return app.get_windows() ?? [];
        } catch (error) {
            console.error(`[dragmon] Obsidian window list failed: ${error}`);
            return [];
        }
    }

    _windowId(window) {
        try {
            return window.get_id();
        } catch (_error) {
            return window;
        }
    }

    _queueObsidianOnBottomMonitor(app, previousIds) {
        const targetMonitor = this._bottomMonitorIndex();
        if (targetMonitor < 0)
            return;

        const runAttempt = tries => {
            const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                tries === 0 ? OBSIDIAN_PLACE_DELAY_MS : OBSIDIAN_PLACE_RETRY_MS, () => {
                    this._idleIds.delete(timeoutId);
                    try {
                        const placed = this._placeObsidianOnMonitor(app, previousIds, targetMonitor);
                        if (!placed && tries + 1 < OBSIDIAN_PLACE_RETRY_LIMIT)
                            runAttempt(tries + 1);
                    } catch (error) {
                        console.error(`[dragmon] placing Obsidian failed: ${error}`);
                    }
                    return GLib.SOURCE_REMOVE;
                });
            this._idleIds.add(timeoutId);
        };

        runAttempt(0);
    }

    _placeObsidianOnMonitor(app, previousIds, targetMonitor) {
        const windows = this._obsidianWindows(app);
        if (!windows.length)
            return false;

        const fresh = windows.find(window => !previousIds.has(this._windowId(window)));
        const window = fresh ?? windows[0];
        if (!window)
            return false;

        this._moveWindowOntoMonitor(window, targetMonitor);
        try {
            window.activate(global.get_current_time());
        } catch (error) {
            console.error(`[dragmon] Obsidian activate failed: ${error}`);
        }

        return window.get_monitor() === targetMonitor;
    }

    _moveWindowOntoMonitor(window, targetMonitor) {
        if (!window || window.get_monitor() === targetMonitor)
            return;

        const wasMaximized = this._windowIsMaximized(window);
        if (wasMaximized)
            window.unmaximize();

        window.move_to_monitor(targetMonitor);

        if (wasMaximized)
            window.maximize();
    }

    _eventPoint(event) {
        try {
            const [x, y] = event.get_coords();
            if (Number.isFinite(x) && Number.isFinite(y))
                return {x, y};
        } catch (error) {
            console.error(`[dragmon] event coords lookup failed: ${error}`);
        }
        return null;
    }

    _pointDistance(a, b) {
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    _doubleTapTimeMs(fromTouch) {
        const settingsTime = this._clutterSetting('double_click_time', 250);
        return fromTouch ? Math.max(settingsTime, DOUBLE_TAP_TIME_MS) : Math.max(settingsTime, 250);
    }

    _doubleClickDistance() {
        return Math.max(this._clutterSetting('double_click_distance', 5), 8);
    }

    _clutterSetting(name, fallback) {
        try {
            const settings = global.stage.get_context()?.get_settings();
            const value = settings?.[name];
            if (Number.isFinite(value) && value > 0)
                return value;
        } catch (error) {
            console.error(`[dragmon] clutter setting ${name} lookup failed: ${error}`);
        }
        return fallback;
    }
}
