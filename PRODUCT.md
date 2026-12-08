# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
Plain static HTML/CSS/JS (chosen by the user; hosted on Ample Computer at gazboard.ample.run). No build step.

## Users
Non-technical people (students, teachers, anyone who needs a whiteboard) who currently land on the GitHub page and find it confusing. They arrive on any device and want the right download without understanding releases, file types or architectures.

## Product Purpose
The public website for GazBoard, a free-form digital whiteboard that runs entirely on the user's own device. The site gets a visitor from "what is this?" to the right download or the web app in one step. Success means a visitor on any device installs or opens GazBoard without ever visiting GitHub.

## Positioning
A whiteboard with no sign-in and no cloud: boards stay on the user's device. It can import Word, PowerPoint and PDF files onto the canvas as pages to draw over.

## Operating Context
- The site detects the visitor's device and offers the matching download, with a switcher for every other device.
- Downloads come from the latest GitHub release (https://github.com/fahim9778/GazBoard/releases/latest), fetched at visit time, with the release page as fallback.
- Web app: https://gazboard.fahim9778.workers.dev/ . Android: https://play.google.com/store/apps/details?id=com.gazboard.app . Windows: Microsoft Store 9NXDZL9B284W (https://apps.microsoft.com/detail/9NXDZL9B284W).
- Release files: Windows installer and portable .exe, macOS .dmg (Apple Silicon and Intel), Ubuntu/Debian .deb, Linux AppImage, Android .apk.
- Downloads are not code-signed, so Windows and macOS show one-time warnings; the site must explain them kindly.

## Capabilities and Constraints
- Free and open source (MIT). No accounts, no analytics, no ads, no tracking (per docs/PRIVACY.md).
- Works offline. Boards live on the device (web version: in that browser only; newer and less tested than desktop).
- No iPhone or iPad app; those visitors are sent to the web app.
- Made by fahim9778 (github.com/fahim9778). Source: https://github.com/fahim9778/GazBoard .

## Brand Commitments
- GazBoard logo (violet rounded square with a monitor, a red zigzag and a yellow square), from the repo's build-icon.png.
- The user's pinned visual direction: minimalist notebook style with the smooth, tactile button press (hard shadow that sinks), carried over from the Scrapbook starter. Eye-catching but calm.
- Tone: welcoming and soothing. Never alarming wording such as "detected" for the visitor's device.
- Real screenshots from the repo only.

## Evidence on Hand
Real screenshots in the GazBoard repo (hero board, pens, import pages, annotate slide, PDF export). No testimonials, user counts or ratings: none may be invented.

## Product Principles
1. One obvious next step for every visitor.
2. Friendly before technical: explain warnings in plain words.
3. Honest about limits (web version, unsigned installers, no iPhone app).
4. Everything real: real screenshots, real links, real versions.

## Accessibility & Inclusion
WCAG AA contrast, visible keyboard focus, reduced-motion respected, works without JavaScript (links fall back to the GitHub release page).
