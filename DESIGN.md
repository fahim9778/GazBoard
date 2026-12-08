---
name: GazBoard Scrapbook
description: A notebook you can press. Warm dot-grid paper, ink outlines and buttons that sink under hard shadows, for the GazBoard download site.
colors:
  paper: "#fff4de"
  card: "#fffdf8"
  ink: "#262116"
  ink-2: "#4a4333"
  accent: "#6466a8"
  accent-hover: "#55579a"
  on-accent: "#fffdf8"
  sun: "#ffd84e"
  mint: "#b8e6a6"
  rose: "#ffb9cc"
  sky: "#a6dcff"
  dark-paper: "#151109"
  dark-card: "#231f15"
  dark-accent: "#a3a5ee"
typography:
  display:
    fontFamily: "Baloo 2, Arial Rounded MT Bold, system-ui, sans-serif"
    fontWeight: 800
    use: "Headline, section headings, buttons, tabs, card titles"
  body:
    fontFamily: "Inter, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "17px"
    lineHeight: 1.55
    use: "Paragraphs, notices, captions. Self-hosted so it never falls back to a serif."
rounded:
  card: "14px"
spacing:
  press: "3px"
components:
  press-button:
    border: "2px solid ink"
    shadow: "hard offset, zero blur, ink colour"
    active: "sinks by 3px, tilts -1deg, shadow collapses"
  shot:
    surface: card
    border: "2px solid ink"
    detail: "washi-tape strip on top, alternating tilt"
  sticky:
    surface: sun
    use: "The detected-device download card"
  notice:
    surface: "card at 78%"
    detail: "light-bulb badge, bold-italic button names"
---

# GazBoard Scrapbook

A notebook you can press. The page is warm dot-grid paper. Every surface has a 2px ink outline and a hard, blur-free shadow, and every button physically sinks when pressed. The tone is welcoming and plain: nothing here should feel like a warning or a sales pitch.

## Colour

- **Paper** `#fff4de` with a faint dot grid is the page. **Card** `#fffdf8` is anything that sits on it.
- **Ink** `#262116` draws every outline, shadow and heading.
- **Accent violet** `#6466a8` is for the one primary action in a view and for the rotating headline word.
- **Sun yellow** `#ffd84e` is reserved for the detected-device download card and the marker underline on the rotating file type. Mint, rose and sky are used only for the three "Good to know" notes and for tape.
- Dark theme (`data-theme="dark"` or the system setting) swaps to a warm near-black paper with lifted accent `#a3a5ee`. Shadows turn to a muted tan so they stay visible.

## Typography

Baloo 2 (display) gives the rounded, hand-lettered feel for anything you read first or press. Inter (body) keeps small text clear. Text lines run to the full column width and wrap naturally; headings are never forced into balanced short lines. Important phrases ("You never need an account", "nothing is sent to a cloud") are bold, and button names inside tips are bold italic.

## Motion

- Buttons: press sinks 3px with a 1deg tilt; shadow collapses. Keyboard Enter and Space do the same.
- Two rotating strips (headline verb, file type) slide upward in turn. With reduced motion they only fade and change more slowly.
- The quick tip is closed until a download button is pressed, then slides open. Store and Play buttons do not open it.

## Layout

- Desktop hero: copy and screenshot on the left; the download card, then a tablet and phone screenshot, on the right so both columns end level.
- Phone: one column, in this order: headline, screenshot, download card. Buttons are full width and stacked.
- Tabs (device gallery, other devices) are pill buttons with the active one filled in accent.

## Do

- Use real screenshots with tape; never drawn mock-ups.
- Show real stars, downloads and file sizes from GitHub; show nothing if they cannot be loaded.
- Keep copy short and kind. No filler taglines.

## Don't

- No gradients, blurred shadows or glassy panels.
- No red or warning styling for the "unsigned app" tip.
- Don't centre long text; centre only short labels and button text.
