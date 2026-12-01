# Installing Feedback Illuminator

Download the newest installer from the project's **GitHub → Releases** page, under "Assets".
You don't need any other software.

## Mac (Apple Silicon or Intel)
1. Download the file ending in **-mac.pkg** and double-click it.
2. macOS says it "can't verify" the installer, because the app isn't registered with Apple yet.
   Click **Done**, then open **System Settings → Privacy & Security**, scroll down, and click
   **Open Anyway** next to the installer. Enter your password if asked.
3. Click **Continue** and **Install**. Feedback Illuminator goes into **Applications**.
4. The first time it listens, allow it to use the audio input. The first time it looks for the
   console, allow it to find devices on your local network.

## Windows 10 / 11
1. Download the file ending in **-setup.exe** and run it.
2. If a blue "Windows protected your PC" box appears, click **More info → Run anyway**.
3. Click through the installer. Feedback Illuminator appears in the Start menu and on the desktop.
4. If Windows asks whether to allow network access, tick **Private networks** and click **Allow**.

## First steps
1. **Console tab:** press **Find**, then click your desk (or type its IP address).
2. **Feedback tab:** pick the input carrying Main L/R. Start in **Suggest** mode.
3. **Auto-EQ tab:** try the **Practice room** first. For the real thing, choose where the test
   signal plays out, which input the measurement mic is on, and which console EQ to adjust.

## Updating
Download the newer installer and install it over the old one. Your settings and saved ring-outs are kept.

---
**About those warnings:** they appear because the app isn't code-signed yet. Removing them takes
an Apple Developer account (US$99 a year) and a Windows signing certificate. Once you have those,
the build can sign the installers automatically.
