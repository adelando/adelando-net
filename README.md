# Adelando.net 🌐

[![Website Live](https://img.shields.io/badge/Live-adelando.net-blue?style=flat-square)](https://adelando.net)

Source for **[adelando.net](https://adelando.net)** — my projects, Minecraft world downloads, GitHub repos and an about page.

The site is plain HTML, CSS and JavaScript. A small build script (no dependencies, just Node) turns the files in `content/` into finished pages in `dist/`, which Cloudflare Workers serves.

## Editing the site

Everything you'd normally change lives in `content/`. Each file has instructions at the top.

| I want to…                                   | Edit this                |
| -------------------------------------------- | ------------------------ |
| Add, remove or reorder a project             | `content/projects.mjs`   |
| Add a world download or a server             | `content/downloads.mjs`  |
| Change the menu, home page text or About page | `content/site.mjs`       |
| Add an image, a demo page or a download file | drop it in `public/`     |
| Change colours or styling                    | `src/site.css` (colours are at the top) |
| Change a page's layout                       | `src/pages.mjs`          |

### Add a project

Open `content/projects.mjs` and paste a new block at the top of the list:

```js
{
  title: "My new thing",
  description: "What it does, in a sentence or two.",
  icon: "🚀",
  accent: "cyan",                  // cyan, magenta or purple
  tags: ["HTML", "JavaScript"],
  featured: true,                  // optional: Featured section + home page
  links: [
    { type: "demo", url: "/projects/my-new-thing.html" },
    { type: "github", url: "https://github.com/adelando/my-new-thing" },
  ],
},
```

Put the demo file in `public/projects/`. The projects page, the tag filter buttons and the home page update on the next build. If something is missing or mistyped, the build tells you which project and what to fix.

## Preview on your computer

You need [Node.js](https://nodejs.org) 18 or newer. Nothing to install after that.

```bash
npm run dev
```

Open http://localhost:8000. The site rebuilds whenever you save a file; refresh the browser to see it.

## Publishing (Cloudflare Workers)

`wrangler.jsonc` tells Cloudflare to serve the `dist/` folder as static files, and to run `worker/index.mjs` for `/api/*`.

| Branch        | What a push does                                              |
| ------------- | ------------------------------------------------------------- |
| `main`        | Builds and deploys the live site, adelando.net                |
| `development` | Builds a **dev preview** at its own workers.dev address; the live site is untouched |

Work on `development`, check the preview, then merge into `main` to go live. Every other branch also gets its own preview.

### One-time Cloudflare setup

In the Cloudflare dashboard open **Workers & Pages → adelando-net → Settings → Builds**, connect this GitHub repository if it isn't already, and fill in both tabs:

| Tab           | Setting           | Value                   |
| ------------- | ----------------- | ----------------------- |
| Production    | Production branch | `main`                  |
| Production    | Build command     | `npm run build`         |
| Production    | Deploy command    | `npx wrangler deploy`   |
| Previews Base | Build command     | `npm run build`         |
| Previews Base | Deploy command    | `npx wrangler preview`  |

`npx wrangler preview` needs the `previews` block in `wrangler.jsonc` (it's there, and empty on purpose). Each branch gets its own preview at a fixed address:

```
https://development-adelando-net.<your-subdomain>.workers.dev
```

Preview copies send a `noindex` header (see `public/_headers`), so search engines ignore them.

### From your computer

```bash
npm run deploy    # publish the live site
npm run preview   # upload a dev preview of the current branch without touching the live site
```

## The traffic globe (`/traffic`)

The page is `trafficPage` in `src/pages.mjs`, with its code in `src/traffic/`. Its figures come from `/api/traffic`, a small Cloudflare Worker in `worker/index.mjs`. The Worker fetches and caches:

| Source | Used for | Needs a token |
| ------ | -------- | ------------- |
| [Cloudflare Radar](https://radar.cloudflare.com/) | human and bot traffic, busiest days, attack routes, confirmed outages | Yes, free |
| [IODA](https://ioda.inetintel.cc.gatech.edu/) | drops detected in the last day | No |

Without the token the page still works, but it only shows outages and says traffic isn't connected.

The busiest days are kept in a KV namespace called `adelando-net-records`. A Cron Trigger checks once a day (with one spare run) whether a newer day beat them, so visitors never trigger that search. To start again from the last 52 weeks, delete the `busiest` key.

**Add the token**

1. In Cloudflare, create a Custom Token with the permission **Account → Radar → Read**.
2. Open **Workers & Pages → adelando-net → Settings → Variables and Secrets** and add a **Secret** named `RADAR_API_TOKEN`. Cloudflare only offers this once a version with the Worker code is live.

Never put the token in this repo. To try it on your computer, set `RADAR_API_TOKEN` in your terminal before `npm run dev`.

Radar's data licence (CC BY-NC 4.0) needs the credit at the bottom of the page to stay, and doesn't allow commercial use.

## What's in the repo

```
content/     the words and data: projects, downloads, site settings
public/      files copied to the site as-is: images, fonts, demo pages, favicon
src/         page templates, the stylesheet and the script
worker/      live data for the traffic globe
tools/       regenerates the globe's map (rarely needed)
build.mjs    turns the above into dist/
dist/        the finished site (generated, not committed)
```

## Drawbridge

`public/projects/drawbridge/` holds the zip builds only, with no `index.html`, so the Drawbridge card's Downloads button returns a 404 until a page is added there or the card links to the zips directly.

## Credits

- 404 replies from [no-as-a-service](https://github.com/hotheadhacker/no-as-a-service).
- Typeface: [Bricolage Grotesque](https://github.com/ateliertriay/bricolage), SIL Open Font License.
