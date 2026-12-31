// @ts-check
// Note: type annotations allow type checking and IDEs autocompletion

const lightCodeTheme = require("prism-react-renderer").themes.github;
const darkCodeTheme = require("prism-react-renderer").themes.dracula;

// GA4 usage analytics: only built into the site when the measurement id is
// present at build time (the docs workflow passes vars.GA_MEASUREMENT_ID).
// No id → no Google tag at all.
const gaMeasurementId = process.env.GA_MEASUREMENT_ID || "";
const docsBaseUrl = process.env.DOCS_BASE_URL || "/";
const docsLane = docsBaseUrl === "/" ? "latest" : docsBaseUrl.replaceAll("/", "");
/** @type {{label: string, path: string}[]} */
const versions = require("./static/versions.json");
// Managed `<!-- webda-video:<deck> -->` blocks: thumbnail links on GitHub/npm, embeds on the site
const remarkVideoEmbeds = require("./src/plugins/video-embeds");

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: "Webda.io",
  tagline: "Focus on your business, not on the basics of an application. Deploy everywhere",
  favicon: "img/favicon.ico",
  // Set the production url of your site here
  url: "https://webda.io",
  // Set the /<baseUrl>/ pathname under which your site is served
  // For GitHub pages deployment, it is often '/<projectName>/'
  baseUrl: docsBaseUrl,
  noIndex: docsLane !== "latest",

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: "loopingz", // Usually your GitHub org/user name.
  projectName: "webda.io", // Usually your repo name.

  onBrokenLinks: "throw",
  customFields: {
    gaMeasurementId
  },
  onBrokenMarkdownLinks: "warn",
  markdown: {
    mermaid: true,
    format: "detect"
  },
  // Even if you don't use internalization, you can use this field to set useful
  // metadata like html lang. For example, if your site is Chinese, you may want
  // to replace "en" with "zh-Hans".
  i18n: {
    defaultLocale: "en",
    locales: ["en"]
  },
  plugins: [
    [
      "@docusaurus/plugin-content-docs",
      {
        id: "contribute",
        path: "contribute",
        routeBasePath: "contribute",
        sidebarPath: "./sidebarsContribute.js",
        remarkPlugins: [remarkVideoEmbeds]
        // ... other options
      }
    ],
    [
      "@docusaurus/plugin-content-docs",
      {
        id: "typedoc",
        path: "typedoc",
        routeBasePath: "typedoc",
        sidebarPath: "./sidebarsTypedoc.js",
        remarkPlugins: [remarkVideoEmbeds]
        // ... other options
      }
    ],
    // /configuration/* → /debug/
    "./src/plugins/configuration",
    // Consent Mode v2 defaults and debug-session hygiene: must precede the Google tag
    ["./src/plugins/analytics", { measurementId: gaMeasurementId }]
  ],

  themes: ["@docusaurus/theme-mermaid"],
  presets: [
    [
      "classic",
      /** @type {import('@docusaurus/preset-classic').Options} */
      {
        docs: {
          sidebarPath: require.resolve("./sidebars.js"),
          path: "./pages",
          remarkPlugins: [remarkVideoEmbeds],
          editUrl: "https://github.com/loopingz/webda.io/tree/main/docs/"
        },
        blog: {
          showReadingTime: true,
          editUrl: "https://github.com/loopingz/webda.io/tree/main/docs/"
        },
        theme: {
          customCss: ["./src/css/custom.css"]
        }
      }
    ]
  ],

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    {
      // Replace with your project's social card
      image: "img/docusaurus-social-card.jpg",
      metadata: [
        { name: "keywords", content: "webda, typescript, framework" },
        { name: "twitter:card", content: "summary_large_image" }
      ],
      ...(docsLane === "latest"
        ? {}
        : {
            announcementBar: {
              id: `docs-${docsLane}`,
              content: `You are viewing documentation for ${docsLane}. <a href="/">See the latest docs here.</a>`,
              isCloseable: false
            }
          }),
      navbar: {
        title: "Webda.io",
        logo: {
          alt: "Webda.io Logo",
          src: "img/webda.svg"
        },
        items: [
          {
            to: "/docs/QuickStart",
            activeBasePath: "pages",
            label: "Quick Start",
            position: "left"
          },
          {
            to: "/docs/Concepts",
            activeBasePath: "pages",
            label: "Concepts",
            position: "left"
          },
          {
            to: "typedoc/core/", // 'api' is the 'out' directory
            activeBasePath: "typedoc",
            label: "Typedoc",
            position: "left"
          },
          {
            // Custom type that renders AppNavbarItem — a link to the debug
            // dashboard (/debug/) with the connection indicator of
            // `webda debug --web`. Defined in docs/src/theme/NavbarItem/ComponentTypes.tsx.
            // Falls back gracefully: if the swizzle is removed, switch back to:
            //   { to: "/debug/", label: "My Application", position: "right" }
            type: "custom-app-link",
            position: "right"
          },
          {
            to: "/contribute/Contribute",
            activeBasePath: "contribute",
            label: "Contribute",
            position: "right"
          },
          {
            type: "dropdown",
            label: `Docs: ${docsLane}`,
            position: "right",
            items: versions.map(({ label, path }) => ({ label, href: `https://webda.io${path}` }))
          },
          {
            // GitHub mark instead of a text label, drawn by .header-github-link in custom.css
            href: "https://github.com/loopingz/webda.io",
            position: "right",
            className: "header-github-link",
            "aria-label": "GitHub repository"
          },
          {
            // Centred in the navbar on wide screens by .navbar-search-centered in custom.css
            type: "search",
            position: "right",
            className: "navbar-search-centered"
          }
        ]
      },
      footer: {
        style: "dark",
        links: [
          {
            title: "Docs",
            items: [
              {
                label: "Quick Start",
                to: "/docs/QuickStart"
              },
              {
                label: "Framework Comparisons",
                to: "/docs/Comparisons"
              },
              {
                label: "Production Hardening",
                to: "/docs/Security/ProductionHardening"
              },
              {
                label: "Modules",
                to: "/docs/Modules"
              },
              {
                label: "Migration Guide",
                to: "/docs/Migration"
              }
            ]
          },
          {
            title: "Community",
            items: [
              {
                label: "GitHub Discussions",
                href: "https://github.com/loopingz/webda.io/discussions"
              },
              {
                label: "GitHub Issues",
                href: "https://github.com/loopingz/webda.io/issues"
              },
              {
                label: "Security Policy",
                href: "https://github.com/loopingz/webda.io/blob/main/SECURITY.md"
              },
              {
                label: "Contribute",
                to: "/contribute/Contribute"
              }
            ]
          },
          {
            title: "Sponsors",
            items: [
              {
                label: "Loopingz",
                href: "https://www.loopingz.com"
              },
              {
                label: "Arize AI",
                href: "https://www.arize.com"
              },
              {
                label: "Tellae",
                href: "https://www.tellae.fr"
              }
            ]
          }
        ],
        copyright: `Copyright © ${new Date().getFullYear()} Webda.io. Built with Docusaurus.`
      },
      prism: {
        theme: lightCodeTheme,
        darkTheme: darkCodeTheme
      },
      // ...
      algolia: {
        // The application ID provided by Algolia
        appId: "UJ1RRJDCSY",

        // Public API key: it is safe to commit it
        apiKey: "c0fea4c80336aa19ac28d1af6a507845",

        indexName: "webda",
        insights: true,

        // Optional: see doc section below
        contextualSearch: true,

        // Optional: Specify domains where the navigation should occur through window.location instead on history.push. Useful when our Algolia config crawls multiple documentation sites and we want to navigate with window.location.href to them.
        externalUrlRegex: "webda.io",

        // Optional: Replace parts of the item URLs from Algolia. Useful when using the same search index for multiple deployments using a different baseUrl. You can use regexp or string in the `from` param. For example: localhost:3000 vs myCompany.com/docs
        replaceSearchResultPathname: {
          from: "/docs/", // or as RegExp: /\/docs\//
          to: "/"
        },

        // Optional: Algolia search parameters
        searchParameters: {},

        // Optional: path for search page that enabled by default (`false` to disable it)
        searchPagePath: "search"

        //... other Algolia params
      }
    }
};

module.exports = config;
