# GazBoard website

The download and landing page for [GazBoard](https://github.com/fahim9778/GazBoard), live at https://gazboard.ample.run.

Plain HTML, CSS and JavaScript. There is no build step: open `index.html` in a browser, or serve the folder with any static host.

- `index.html`: the page, including the share-preview (Open Graph) tags
- `styles.css`: the notebook look, buttons and layout
- `app.js`: device detection, real downloads from the latest GitHub release, live star and download counts, rotating words, tabs, theme switch
- `assets/`: fonts (Baloo 2, Inter), screenshots and the share image (`assets/img/og.png`, 1200×630)
- `DESIGN.md` and `PRODUCT.md`: the design system and product notes

Release data comes from the GitHub API at page load, with a saved copy as a fallback if GitHub is unreachable.

The share image is cached by Facebook. After changing it, bump the `?v=` number in the two image tags in `index.html` and press "Scrape Again" in the Facebook Sharing Debugger.
