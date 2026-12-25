# daily-news-updates-and-current-website-changes
New repository for all wwotbs.com latest updated news and website updates
upload new website and daily news files

## Daily news updater

`scripts/update-news.mjs` requires Node.js 20 or later and an Anthropic API key
with access to the configured model and web search. Set `ANTHROPIC_API_KEY` in
the environment, then run `node scripts/update-news.mjs`. Optionally set
`NEWS_MODEL` to override the default model. Generated editions are written to
`public/news/`.

The included `.github/workflows/wwotbs-site.yml` schedules updates and supports
manual runs. Add `ANTHROPIC_API_KEY` as a GitHub Actions secret; `NEWS_MODEL`
can be set as a repository variable. The workflow can also upload news using
the FTP secrets described in the workflow.

The website is not currently in this repository. The workflow's homepage guard
requires a valid `public/index.html` of at least 50,000 bytes (or a suitable
version in Git history); otherwise the workflow fails before updating news.
The workflow also unpacks `wwotbs-site.zip` if present and commits changes to
`main`. Deployment requires the website's hosting to be configured separately.
