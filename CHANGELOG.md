# Changelog

## Unreleased

- A device-info validation error no longer stays on screen once the device snapshot is already known.
- Setup messages show as toasts at the bottom right. Status messages disappear after a few seconds; errors stay until the problem is resolved.

## Unreleased

- A device-info validation error no longer stays on screen once the device snapshot is already known.

## 1.2.0

- The device picker, layer prompt and status show the device's name instead of its serial number. If Input doesn't report a name, they show the model or device ID. Devices with the same label are numbered.
- Updated Input Kit to 0.5.0, which adds device names and allows faster device updates over USB.

## 1.1.0

- The bundled Cursor layer turns its backlight and underglow off instead of copying the lighting of the profile's last layer.
- The Cursor action groups use Input's blue (#0D72FF).
- Updated Input Kit to 0.4.0, which checks layer definitions before sending them.

## 1.0.0

First public release on the Cursor Marketplace.

- Six Agent Keys that open your chats in the Agents Window and show their status with lighting.
- Dial navigation between chats, plus New Chat, Model Picker, Approve, Decline, Send and hold-to-talk controls.
- A guided setup page for pairing with Input and adding the bundled Cursor layer.
- Settings for brightness, dimming, the off timer and how chats are arranged on the keys.
- Support for macOS and Windows using the runtime that ships with Cursor.
