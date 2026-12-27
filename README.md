# duo

Zenbook Duo helpers: `duo` display/keyboard watcher, and the `dragmon@theo` GNOME Shell extension.

## duo

Deps: `gnome-monitor-config`, `gdctl`, `inotify-tools`, `dconf`, `gdbus`, `iio-sensor-proxy`. User must be in `wheel`.

The watcher also rotates the active panel(s) from the accelerometer. Dual-screen portrait layouts go side by side. GNOME orientation lock disables rotation. Check with `monitor-sensor --accel` while turning the laptop.

```sh
mkdir -p ~/.local/bin
install -m 755 duo ~/.local/bin/duo
```

Allow writing the bottom panel `inhibited` flag:

```sh
sudo tee /etc/udev/rules.d/99-duo-touch.rules >/dev/null <<'EOF'
SUBSYSTEM=="input", ACTION=="add", ATTR{id/vendor}=="04f3", ATTR{id/product}=="42ec", \
  RUN+="/usr/bin/chgrp wheel /sys%p/inhibited", RUN+="/usr/bin/chmod 664 /sys%p/inhibited"
EOF
sudo udevadm control --reload
sudo udevadm trigger --subsystem-match=input
```

```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/duo-watch.service <<'EOF'
[Unit]
Description=Zenbook Duo display watcher
After=graphical-session.target
PartOf=graphical-session.target
ConditionPathExists=%h/.local/bin/duo

[Service]
Type=simple
ExecStart=%h/.local/bin/duo watch
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now duo-watch.service
```

If the unit file changes later:

```sh
systemctl --user daemon-reload
systemctl --user start duo-watch.service
```

```sh
duo status
duo toggle
```

## dragmon@theo

GNOME Shell 51.

```sh
mkdir -p ~/.local/share/gnome-shell/extensions
cp -a dragmon@theo ~/.local/share/gnome-shell/extensions/
glib-compile-schemas ~/.local/share/gnome-shell/extensions/dragmon@theo/schemas
gnome-extensions enable dragmon@theo
```

On Wayland, log out and back in if the extension does not show up ('gnome-session-quit --logout'). Then enable it again if needed.
