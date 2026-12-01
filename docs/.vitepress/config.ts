import { existsSync, readFileSync } from "node:fs";
import { defineConfig, type DefaultTheme } from "vitepress";

// The API reference's sidebar, written by TypeDoc (npm run api) next to the pages it generates.
const apiSidebarFile = new URL("../api/typedoc-sidebar.json", import.meta.url);
const apiSidebar: DefaultTheme.SidebarItem[] = existsSync(apiSidebarFile) ? JSON.parse(readFileSync(apiSidebarFile, "utf8")) : [];

const guide: DefaultTheme.SidebarItem[] = [
    {
        text: "Introduction",
        items: [
            { text: "Getting Started", link: "/guide/getting-started" },
            { text: "Connections", link: "/guide/connections" }
        ]
    },
    {
        text: "Models and Queries",
        items: [
            { text: "Models", link: "/guide/models" },
            { text: "Migrations", link: "/guide/migrations" },
            { text: "Querying", link: "/guide/querying" },
            { text: "Relations", link: "/guide/relations" },
            { text: "Writing", link: "/guide/writing" },
            { text: "Transactions", link: "/guide/transactions" },
            { text: "Plain Mode", link: "/guide/plain-mode" }
        ]
    },
    {
        text: "More",
        items: [
            { text: "API Resources", link: "/guide/api-resources" },
            { text: "Factories and Pruning", link: "/guide/factories" },
            { text: "Databases", link: "/guide/databases" }
        ]
    }
];

export default defineConfig({
    title: "folio-orm",
    description: "Active Record models for TypeScript: typed queries, relations, migrations and transactions for Postgres, MySQL and SQLite.",
    head: [
        ["link", { rel: "icon", type: "image/svg+xml", href: "/folio-orm/logo.svg" }],
        ["meta", { name: "theme-color", content: "#0f766e" }]
    ],
    base: "/folio-orm/",
    cleanUrls: true,
    lastUpdated: true,
    // the design notes and research in this folder aren't pages of the site
    srcExclude: ["design.md", "coverage.md", "eloquent-vs-sutando.md", "parts/**"],
    themeConfig: {
        logo: "/logo.svg",
        nav: [
            { text: "Guide", link: "/guide/getting-started" },
            { text: "Migrations", link: "/guide/migrations" },
            { text: "API", link: "/api/" }
        ],
        sidebar: { "/guide/": guide, "/api/": [{ text: "API reference", link: "/api/" }, ...apiSidebar] },
        search: { provider: "local" },
        editLink: { pattern: "https://github.com/folio-orm/folio-orm/edit/main/docs/:path", text: "Edit this page on GitHub" },
        socialLinks: [{ icon: "github", link: "https://github.com/folio-orm/folio-orm" }],
        outline: { level: [2, 3] },
        footer: { message: "Released under the MIT License." }
    }
});
