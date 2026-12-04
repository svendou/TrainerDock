use reqwest::{Client, Url};
use scraper::{ElementRef, Html, Selector};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const SITE: &str = "https://flingtrainer.com";
const TRAINER_CATEGORY: &str = "5";
const PAGE_SIZE: &str = "18";
const FIELDS: &str = "id,title,link,content,modified_gmt,_links,_embedded";

#[derive(Deserialize)]
struct Rendered {
    rendered: String,
}

#[derive(Deserialize)]
struct Post {
    id: u64,
    title: Rendered,
    link: String,
    content: Rendered,
    modified_gmt: String,
    #[serde(rename = "_embedded", default)]
    embedded: Embedded,
}

#[derive(Default, Deserialize)]
struct Embedded {
    #[serde(rename = "wp:featuredmedia", default)]
    media: Vec<Media>,
}

#[derive(Deserialize)]
struct Media {
    #[serde(default)]
    source_url: String,
    #[serde(default)]
    media_details: MediaDetails,
}

#[derive(Default, Deserialize)]
struct MediaDetails {
    #[serde(default)]
    sizes: std::collections::BTreeMap<String, MediaSize>,
}

#[derive(Deserialize)]
struct MediaSize {
    source_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trainer {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub game_version: String,
    pub updated: String,
    pub platforms: Vec<String>,
    pub options: String,
    pub cover: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPage {
    trainers: Vec<Trainer>,
    has_next: bool,
}

#[derive(Clone, Serialize)]
pub struct Version {
    pub key: String,
    pub name: String,
    pub date: String,
    pub size: String,
    pub downloaded: bool,
    #[serde(skip)]
    pub url: Url,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TrainerOption {
    pub key: String,
    pub label: String,
}

impl From<Post> for Trainer {
    fn from(post: Post) -> Self {
        let title_fragment = Html::parse_fragment(&post.title.rendered);
        let title = clean_text(title_fragment.root_element());
        let intro = post
            .content
            .rendered
            .split_once("<!--more-->")
            .map(|(intro, _)| intro)
            .unwrap_or_else(|| post.content.rendered.lines().next().unwrap_or_default());
        let summary = Html::parse_fragment(intro);
        let platform_titles = Selector::parse("svg title").unwrap();
        let platforms: Vec<_> = summary.select(&platform_titles).map(clean_text).collect();
        let text = clean_text(summary.root_element());
        let mut fields = text.split('·').map(str::trim);
        let options = fields.next().unwrap_or_default();
        let options = options
            .strip_suffix(" Options")
            .filter(|value| value.parse::<u32>().is_ok())
            .unwrap_or_default()
            .to_owned();
        let mut game_version = fields
            .next()
            .and_then(|s| s.strip_prefix("Game Version:"))
            .unwrap_or_default();
        for platform in &platforms {
            game_version = game_version
                .trim()
                .strip_prefix(platform)
                .unwrap_or(game_version);
        }
        let updated = fields
            .next()
            .and_then(|s| s.strip_prefix("Last Updated: "))
            .map(|s| {
                s.split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .replace('.', "-")
            })
            .filter(|s| s.len() == 10 && s.bytes().all(|c| c.is_ascii_digit() || c == b'-'))
            .unwrap_or_else(|| {
                post.modified_gmt
                    .split('T')
                    .next()
                    .unwrap_or_default()
                    .to_owned()
            });
        let cover = post.embedded.media.first().and_then(|media| {
            ["medium_large", "large", "full", "medium"]
                .into_iter()
                .filter_map(|key| {
                    media
                        .media_details
                        .sizes
                        .get(key)
                        .map(|size| size.source_url.as_str())
                })
                .chain(std::iter::once(media.source_url.as_str()))
                .find(|url| Url::parse(url).is_ok_and(|url| is_cover_url(&url)))
                .map(str::to_owned)
        });
        Self {
            id: post.id,
            title: title.strip_suffix(" Trainer").unwrap_or(&title).to_owned(),
            url: post.link,
            game_version: game_version.trim().to_owned(),
            updated,
            platforms,
            options,
            cover,
        }
    }
}

pub fn on_source(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("flingtrainer.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn is_cover_url(url: &Url) -> bool {
    on_source(url) && url.path().starts_with("/wp-content/uploads/")
}

fn trainer_url(url: &str) -> Result<Url, String> {
    Url::parse(url)
        .ok()
        .filter(|url| on_source(url) && url.path().starts_with("/trainer/"))
        .ok_or_else(|| "FLiNG 返回了无效的修改器页面地址。".into())
}

fn clean_text(element: ElementRef<'_>) -> String {
    element
        .text()
        .flat_map(str::split_whitespace)
        .collect::<Vec<_>>()
        .join(" ")
}

pub async fn search(client: &Client, query: &str, page: u32) -> Result<CatalogPage, String> {
    if query.is_empty() {
        return homepage(client, page).await;
    }
    let response = client
        .get(format!("{SITE}/wp-json/wp/v2/posts"))
        .query(&[
            ("categories", TRAINER_CATEGORY),
            ("per_page", PAGE_SIZE),
            ("_fields", FIELDS),
            ("_embed", "wp:featuredmedia"),
            ("search", query),
            ("search_columns[]", "post_title"),
        ])
        .query(&[("page", page)])
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?;
    let pages = response
        .headers()
        .get("x-wp-totalpages")
        .and_then(|value| value.to_str().ok()?.parse::<u32>().ok())
        .unwrap_or(1);
    let posts: Vec<Post> = response.json().await.map_err(network_error)?;
    Ok(CatalogPage {
        trainers: posts
            .into_iter()
            .filter(|post| trainer_url(&post.link).is_ok())
            .map(Trainer::from)
            .collect(),
        has_next: pages > page,
    })
}

async fn homepage(client: &Client, page: u32) -> Result<CatalogPage, String> {
    let url = if page == 1 {
        format!("{SITE}/")
    } else {
        format!("{SITE}/page/{page}/")
    };
    let html = client
        .get(&url)
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?
        .text()
        .await
        .map_err(network_error)?;
    let (ids, has_next) = homepage_order(&html, page);
    if ids.is_empty() {
        return Err("暂时无法读取 FLiNG 首页的更新条目，请刷新重试。".into());
    }
    let include = ids.iter().map(u64::to_string).collect::<Vec<_>>().join(",");
    let count = ids.len().to_string();
    let posts: Vec<Post> = client
        .get(format!("{SITE}/wp-json/wp/v2/posts"))
        .query(&[
            ("include", include.as_str()),
            ("per_page", count.as_str()),
            ("orderby", "include"),
            ("_fields", FIELDS),
            ("_embed", "wp:featuredmedia"),
        ])
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?
        .json()
        .await
        .map_err(network_error)?;
    Ok(CatalogPage {
        trainers: posts
            .into_iter()
            .filter(|post| trainer_url(&post.link).is_ok())
            .map(Trainer::from)
            .collect(),
        has_next,
    })
}

fn homepage_order(html: &str, page: u32) -> (Vec<u64>, bool) {
    let document = Html::parse_document(html);
    let articles = Selector::parse("article.category-trainer[id^=post-]").unwrap();
    let ids = document
        .select(&articles)
        .filter_map(|article| {
            article
                .attr("id")?
                .strip_prefix("post-")?
                .parse::<u64>()
                .ok()
        })
        .take(100)
        .collect();
    let next_link = format!("/page/{}/", page.saturating_add(1));
    let links = Selector::parse("a[href]").unwrap();
    let has_next = document.select(&links).any(|link| {
        link.attr("href").is_some_and(|href| {
            href.trim_end_matches('/')
                .ends_with(next_link.trim_end_matches('/'))
        })
    });
    (ids, has_next)
}

pub async fn load_trainer(client: &Client, id: u64) -> Result<Trainer, String> {
    let post: Post = client
        .get(format!("{SITE}/wp-json/wp/v2/posts/{id}"))
        .query(&[("_fields", FIELDS), ("_embed", "wp:featuredmedia")])
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?
        .json()
        .await
        .map_err(network_error)?;
    trainer_url(&post.link)?;
    Ok(post.into())
}

pub async fn versions(client: &Client, trainer: &Trainer) -> Result<(Vec<Version>, bool), String> {
    let (source, html) = trainer_page(client, trainer).await?;
    Ok(parse_versions(&source, &Html::parse_document(&html)))
}

pub async fn versions_and_options(
    client: &Client,
    trainer: &Trainer,
) -> Result<(Vec<Version>, Vec<TrainerOption>), String> {
    let (source, html) = trainer_page(client, trainer).await?;
    let doc = Html::parse_document(&html);
    Ok((parse_versions(&source, &doc).0, parse_options(&doc)))
}

async fn trainer_page(client: &Client, trainer: &Trainer) -> Result<(Url, String), String> {
    let source = trainer_url(&trainer.url)?;
    let html = client
        .get(source.clone())
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?
        .text()
        .await
        .map_err(network_error)?;
    Ok((source, html))
}

fn parse_versions(source: &Url, doc: &Html) -> (Vec<Version>, bool) {
    let rows = Selector::parse("tr").unwrap();
    let cells = Selector::parse("td").unwrap();
    let link = Selector::parse("a.attachment-link[href]").unwrap();
    let mut versions = Vec::new();
    let mut has_auto = false;
    for row in doc.select(&rows) {
        let Some(anchor) = row.select(&link).next() else {
            continue;
        };
        let Ok(url) = source.join(anchor.attr("href").unwrap_or_default()) else {
            continue;
        };
        if !on_source(&url) {
            continue;
        }
        if url.path() == "/download.php" {
            has_auto = true;
            continue;
        }
        if !["/downloads/", "/attachments/"]
            .iter()
            .any(|prefix| url.path().starts_with(prefix))
        {
            continue;
        }
        let name = clean_text(anchor);
        let mut cells = row.select(&cells).skip(1).map(clean_text);
        let date = cells.next().unwrap_or_default();
        let size = cells.next().unwrap_or_default();
        let key = format!("{:x}", Sha256::digest(format!("{url}\n{name}\n{date}")));
        versions.push(Version {
            key,
            name,
            date,
            size,
            downloaded: false,
            url,
        });
    }
    versions.sort_by(|a, b| b.date.cmp(&a.date));
    (versions, has_auto)
}

fn parse_options(doc: &Html) -> Vec<TrainerOption> {
    let headings = Selector::parse("h1, h2, h3, h4, h5, h6").unwrap();
    let Some(heading) = doc
        .select(&headings)
        .find(|heading| clean_text(*heading).eq_ignore_ascii_case("options"))
    else {
        return Vec::new();
    };
    let mut text = String::new();
    for block in heading.next_siblings().filter_map(ElementRef::wrap) {
        if headings.matches(&block) || block.value().name() == "table" {
            break;
        }
        option_text(block, &mut text);
        text.push('\n');
    }
    text.lines()
        .filter_map(|line| {
            let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
            let (key, label) = [" – ", " — ", " - "]
                .iter()
                .find_map(|separator| line.split_once(separator))?;
            let minus = if key.ends_with("Num") {
                label
                    .strip_prefix("– ")
                    .or_else(|| label.strip_prefix("- "))
            } else {
                None
            };
            let (key, label) = match minus {
                Some(rest) => (format!("{key} –"), rest),
                None => (key.to_owned(), label),
            };
            (!key.is_empty() && !label.is_empty()).then(|| TrainerOption {
                key,
                label: label.to_owned(),
            })
        })
        .collect()
}

fn option_text(element: ElementRef<'_>, text: &mut String) {
    let name = element.value().name();
    if matches!(name, "script" | "style" | "svg" | "noscript") {
        return;
    }
    for child in element.children() {
        if let Some(value) = child.value().as_text() {
            text.push_str(value);
        } else if let Some(child) = ElementRef::wrap(child) {
            option_text(child, text);
        }
    }
    if matches!(name, "br" | "p" | "li" | "div") {
        text.push('\n');
    }
}

pub fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        return "连接 FLiNG 超时，请重试。".into();
    }
    if let Some(status) = error.status() {
        return format!("FLiNG 返回了 HTTP {status}，请重试或打开来源页面。");
    }
    if error.is_decode() {
        return "暂时无法读取 FLiNG 的响应，请稍后重试。".into();
    }
    "暂时无法连接 FLiNG，请检查网络后重试。".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_option_lines_without_tooltip_scripts_or_notes() {
        let html = Html::parse_document(
            r#"<h6>Options</h6>
            <p>Num 1 &ndash; Infinite Health<span><svg><title>Tooltip</title></svg></span><br>
            Ctrl+Num &ndash; &ndash; Teleport<script>ignore me</script></p>
            <h6>Notes</h6><p>Foo &ndash; Bar</p>"#,
        );
        let options = parse_options(&html);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0].label, "Infinite Health");
        assert_eq!(options[1].key, "Ctrl+Num –");
        assert_eq!(options[1].label, "Teleport");
    }

    #[test]
    fn reads_versions_in_date_order_and_ignores_foreign_links() {
        let source = Url::parse("https://flingtrainer.com/trainer/demo/").unwrap();
        let html = r#"<table>
            <tr><td><a class="attachment-link" href="/downloads/old,,">Demo &amp; Game 1</a></td><td>2025-01-01 09:00</td><td>100 KB</td></tr>
            <tr><td><a class="attachment-link" href="/download.php?title_id=1">Auto</a></td><td>2026-03-01</td></tr>
            <tr><td><a class="attachment-link" href="//example.org/downloads/other">Other</a></td><td>2026-03-01</td></tr>
            <tr><td><a class="attachment-link" href="/downloads/new,,">Demo 2</a></td><td>2026-02-01 10:00</td><td>200 KB</td></tr>
            </table>"#;
        let (versions, has_auto) = parse_versions(&source, &Html::parse_document(html));
        assert!(has_auto);
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].name, "Demo 2");
        assert_eq!(versions[0].size, "200 KB");
        assert_eq!(versions[1].name, "Demo & Game 1");
        assert_ne!(versions[1].key, versions[0].key);
    }

    #[test]
    fn matches_the_homepage_order_and_pagination() {
        let html = r#"<article id="post-12" class="category-trainer"></article>
            <article id="post-86"></article><article id="post-43" class="category-trainer"></article>
            <a href="https://flingtrainer.com/page/2/">Next</a>"#;
        assert_eq!(homepage_order(html, 1), (vec![12, 43], true));
        assert_eq!(homepage_order(html, 2), (vec![12, 43], false));
    }

    #[test]
    fn decodes_trainer_summary_and_platforms() {
        let summary = r#"<p>15 Options · Game Version: <svg><title>Steam</title></svg><svg><title>Xbox/Game Pass</title></svg> v1.0-v2.0+ · Last Updated: 2026.11.26<!--more--></p>"#;
        let trainer = Trainer::from(Post {
            id: 1,
            title: Rendered {
                rendered: "Game &amp; Studio Trainer".into(),
            },
            content: Rendered {
                rendered: summary.into(),
            },
            modified_gmt: "2026-11-27T00:00:00".into(),
            embedded: Embedded::default(),
            link: format!("{SITE}/trainer/demo/"),
        });
        assert_eq!(trainer.title, "Game & Studio");
        assert_eq!(trainer.updated, "2026-11-26");
        assert_eq!(trainer.game_version, "v1.0-v2.0+");
        assert_eq!(trainer.options, "15");
        assert_eq!(trainer.platforms, ["Steam", "Xbox/Game Pass"]);
    }
}
