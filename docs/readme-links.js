const path = require("path");

const repoUrl = "https://github.com/loopingz/webda.io/tree/main";
const siteUrl = "https://webda.io";

/**
 * Turn the relative links of a package README into GitHub URLs.
 *
 * typedoc copies every relatively linked file into `_media`, and a link to a directory
 * (`](../core)`) copies the whole directory, node_modules included: hundreds of thousands
 * of files per package, which made the docs build run for hours.
 * @param {string} content - README of the package
 * @param {string} packageName - folder under ../packages
 * @returns {string} the README with absolute links
 */
function githubLinks(content, packageName) {
  const base = `packages/${packageName}/`;
  return content.replace(/\]\((\.{1,2}\/[^)\s]*)\)/g, (_match, target) => {
    const resolved = path.posix.normalize(base + target);
    return `](${repoUrl}/${resolved})`;
  });
}

/**
 * Point the links of a README copied in `pages/Modules/<package>/` at the pages of the site.
 *
 * A package README links to the guides (`docs/pages/...`), to the README of the other packages and to the API
 * reference with addresses that work on GitHub and npm. In the site they are pages of the site: a relative link
 * keeps the reader on the version of the documentation they are reading, and the build checks that it exists.
 * @param {string} content - README with absolute links, see githubLinks
 * @param {string} packageName - folder under ../packages
 * @param {(name: string) => boolean} hasPage - whether a package has a page under `pages/Modules`
 * @returns {string} the README with site links
 */
function siteLinks(content, packageName, hasPage) {
  const from = `Modules/${packageName}`;
  return content
    .replace(
      new RegExp(`\\]\\(${repoUrl}/docs/pages/([^)\\s#]+)(#[^)\\s]*)?\\)`, "g"),
      (_match, page, anchor) => `](${path.posix.relative(from, page)}${anchor ?? ""})`
    )
    .replace(
      new RegExp(`\\]\\(${repoUrl}/packages/([\\w-]+)(?:/|/README\\.md)?(#[^)\\s]*)?\\)`, "g"),
      (match, name, anchor) => {
        if (name === packageName) {
          return anchor ? `](${anchor})` : match;
        }
        return hasPage(name) ? `](../${name}/README.md${anchor ?? ""})` : match;
      }
    )
    .replace(new RegExp(`\\]\\(${siteUrl}(/typedoc/[^)\\s]*)\\)`, "g"), (_match, route) => `](${route})`);
}

const headerMarkup = "\n<!-- README_HEADER -->\n";
const footerMarkup = "\n<!-- README_FOOTER -->\n";

/**
 * Build the page of a module from the README that typedoc rendered for its package.
 *
 * The header and the footer of the package README (badges, sponsors) are for GitHub and npm: the page keeps what is
 * between their markers.
 * @param {string} rendered - README.md written by typedoc
 * @param {object} options - the package
 * @param {string} options.packageName - folder under ../packages
 * @param {string} options.npmName - name of the package on npm, the label of the page
 * @param {string} options.videoBlock - video of the existing page, kept when the README has none
 * @param {(name: string) => boolean} options.hasPage - whether a package has a page under `pages/Modules`
 * @returns {{site: string, typedoc: string}} the page of `pages/Modules/<package>` and the README of its API reference
 */
function modulePage(rendered, { packageName, npmName, videoBlock, hasPage }) {
  let body = rendered;
  if (body.includes(headerMarkup)) {
    body = body.substring(body.indexOf(headerMarkup) + headerMarkup.length);
  }
  if (body.includes(footerMarkup)) {
    body = body.substring(0, body.indexOf(footerMarkup));
  }
  // The video of a module is in its package README; the one of the page is kept for a package without it
  const video = body.includes("<!-- webda-video:") ? "" : videoBlock;
  const typedoc = `---\nsidebar_label: "${npmName}"\n---\n# ${packageName}${video}\n${body}`;
  // Without a package README, typedoc's README is its index, whose links are relative to the typedoc
  // section: point them at the typedoc routes so the copy in pages/Modules does not break the build
  const site = siteLinks(
    typedoc.replace(
      /\]\((?![a-z]+:|#|\/)([^)\s]+?)\.md(#[^)\s]*)?\)/g,
      (_match, target, anchor) => `](/typedoc/${packageName}/${target}${anchor ?? ""})`
    ),
    packageName,
    hasPage
  );
  return { site, typedoc };
}

module.exports = { githubLinks, siteLinks, modulePage, repoUrl };
