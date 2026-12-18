# Desktop buddy + weather display for the Adafruit PyPortal.
#
# Shows the CRT robot while a coding session is active (state arrives as JSON
# lines over USB serial from host/pyportal_bridge.py), and falls back to a
# weather screen when all sessions have been idle for a while.
# No Wi-Fi: the bridge fetches the weather and sends it, plus the local time,
# over the same USB serial link.
# While Spotify plays, the buddy wears headphones; when idle it shows a
# "listening" screen with the song and artist instead of the weather.
import gc
import sys
import json
import time
import board
import displayio
import neopixel
import rtc
import supervisor
import adafruit_touchscreen

cwd = ("/" + __file__).rsplit('/', 1)[0]
sys.path.append(cwd)
from weather_view import WeatherView  # pylint: disable=wrong-import-position
from claude_buddy import ClaudeBuddy, BUSY_MODES  # pylint: disable=wrong-import-position

# ---- settings ---------------------------------------------------------
IDLE_TIMEOUT = 180        # s idle before showing weather (keep IDLE_SHOWN in the bridge equal)
BUSY_TIMEOUT = 1800       # s a busy/permission state may stay up without news
THINK_TIMEOUT = 300       # s "thinking" may stay up without news (e.g. after Esc)
BRIDGE_TIMEOUT = 20       # s of serial silence => bridge gone => weather
TOUCH_EVERY = 0.05        # s between touchscreen reads
TAP_GAP = 0.3             # s after a tap before another one counts
FRAME_MS = 33             # aim for 30 fps, including time spent drawing
TICKS_MASK = (1 << 29) - 1  # supervisor.ticks_ms() wraps at 2**29
EPOCH_MS = 3600000        # keep floating-point seconds small on long uptimes

display = board.DISPLAY
display.rotation = 0
display.auto_refresh = False

pixel = neopixel.NeoPixel(board.NEOPIXEL, 1, brightness=0.15)
pixel[0] = 0

root = displayio.Group()
display.root_group = root
gfx = WeatherView(am_pm=True)
root.append(gfx)
touch = adafruit_touchscreen.Touchscreen(
    board.TOUCH_XL, board.TOUCH_XR, board.TOUCH_YD, board.TOUCH_YU,
    calibration=((5200, 59000), (5800, 57000)), size=(320, 240))
buddy = ClaudeBuddy()
root.append(buddy)
gfx.hidden = True
buddy.cache_music_pose(display)
buddy.hidden = True
gfx.hidden = False
display.auto_refresh = True
gc.collect()
print("buddy ready, mem free:", gc.mem_free())


class SerialLines:
    """Non-blocking reader for JSON lines arriving on the USB console.

    Bytes go into fixed buffers (no string building per character), and only
    the newest complete line is parsed, to keep heap churn low.
    """

    MAX = 1024

    def __init__(self):
        self.buf = bytearray(self.MAX)
        self.n = 0
        self.line = bytearray(self.MAX)
        self.line_n = 0

    def poll(self):
        got = False
        budget = 4096
        while supervisor.runtime.serial_bytes_available and budget > 0:
            chunk = sys.stdin.read(min(supervisor.runtime.serial_bytes_available, 256))
            data = chunk.encode()                               # iterate ints, not 1-char strs
            budget -= len(data)
            for o in data:
                if o == 10:                                     # "\n"
                    if self.n and self.buf[0] == 0x7B:          # starts with "{"
                        self.buf, self.line = self.line, self.buf   # swap, no copy
                        self.line_n = self.n
                        got = True
                    self.n = 0
                elif self.n < self.MAX:
                    self.buf[self.n] = o if o < 128 else 0x3F   # "?"
                    self.n += 1
                else:
                    self.n = 0                                  # overlong: drop
        if not got:
            return None
        try:
            return json.loads(str(self.line[:self.line_n], "ascii"))
        except ValueError:
            return None


def session_wanted(snap, rx, now):
    if snap is None or now - rx > BRIDGE_TIMEOUT:
        return False
    if now - rx < snap.get("ov", 0):      # a tap picked this session: keep it up
        return True
    age = snap.get("age", 0) + (now - rx)
    mode = snap.get("m")
    if mode == "thinking":
        return age < THINK_TIMEOUT
    if mode == "permission" or mode in BUSY_MODES:
        return age < BUSY_TIMEOUT
    if mode == "bye":
        return age < 30
    return age < IDLE_TIMEOUT


def sync_clock(tm):
    """Set the RTC from the bridge's [y, mo, d, h, mi, s] local time if it drifted."""
    t = time.struct_time((tm[0], tm[1], tm[2], tm[3], tm[4], tm[5], 0, -1, -1))
    if abs(time.mktime(t) - time.time()) > 2:
        rtc.RTC().datetime = t
        return True
    return False


def music_playing(snap, rx, now):
    return bool(snap and snap.get("mu") and now - rx <= BRIDGE_TIMEOUT)


serial_in = SerialLines()
snap, snap_rx = None, 0.0
showing_buddy = False
clock_drawn = -100.0
touch_at = tap_at = 0.0
touching = False

gc_at = 0.0
mem_report_at = 0.0
mem_errors = []
epoch = supervisor.ticks_ms()

while True:
    try:
        # Large time.monotonic() floats can advance in half-second jumps after
        # weeks of uptime. Subtract integer ticks before converting to seconds.
        frame = supervisor.ticks_ms()
        elapsed = (frame - epoch) & TICKS_MASK
        if elapsed >= EPOCH_MS:
            epoch = (epoch + EPOCH_MS) & TICKS_MASK
            shift = EPOCH_MS // 1000
            buddy.rebase(shift)
            snap_rx -= shift
            clock_drawn -= shift
            touch_at -= shift
            tap_at -= shift
            gc_at -= shift
            mem_report_at -= shift
            elapsed -= EPOCH_MS
        now = elapsed / 1000
        s = serial_in.poll()
        if s is not None:
            snap, snap_rx = s, now
            buddy.update(s, now)
            if "wx" in s:
                gfx.show(s["wx"])
            if "tm" in s and sync_clock(s["tm"]):
                clock_drawn = -100.0

        session = session_wanted(snap, snap_rx, now)
        music = music_playing(snap, snap_rx, now)
        buddy.set_music_view(music and not session)
        want = session or music
        if want != showing_buddy:
            showing_buddy = want
            display.auto_refresh = not want
            print("screen:", "buddy" if want else "weather")
            buddy.hidden = not want
            gfx.hidden = want
            if not want:
                pixel[0] = 0
                clock_drawn = -100.0

        if showing_buddy:
            if now - gc_at > 1.0:                # small, regular clean-ups
                gc.collect()
                gc_at = now
                if now - mem_report_at > 300:
                    print("mem free:", gc.mem_free())
                    mem_report_at = now
            if session and now - touch_at >= TOUCH_EVERY:   # taps only on session screens
                touch_at = now
                pressed = touch.touch_point is not None
                if pressed and not touching and now - tap_at >= TAP_GAP:
                    tap_at = now
                    print("@tap")                       # the bridge switches sessions
                touching = pressed
            buddy.tick(now)
            pixel[0] = buddy.pixel_color(now)
            # Present one complete pose, then wait only for the unused budget.
            display.refresh()
            remaining = FRAME_MS - ((supervisor.ticks_ms() - frame) & TICKS_MASK)
            if remaining > 0:
                time.sleep(remaining / 1000)
            continue

        # ---- weather mode: data and time arrive with the bridge snapshots ----
        if now - clock_drawn >= 30:
            gfx.update_time()
            clock_drawn = now
        time.sleep(0.1)
    except MemoryError as e:
        # heap too fragmented: tidy up and keep going; restart if it keeps happening
        gc.collect()
        now = time.monotonic()
        mem_errors = [t for t in mem_errors if now - t < 60] + [now]
        print("MemoryError:", e, "free:", gc.mem_free(), "count:", len(mem_errors))
        if len(mem_errors) >= 3:
            print("too many MemoryErrors, restarting code.py")
            supervisor.reload()
