from dataclasses import dataclass


@dataclass
class Comment:
    username: str
    text: str
    likes: int
    replies: int
    posted_at: str | None
    avatar_url: str | None
    image_urls: list[str]


@dataclass
class Post(Comment):
    url: str
    comments_has_next_page: bool | None = None
    comments_cursor_available: bool | None = None
    comments_access_limited: bool = False


@dataclass
class SearchHit:
    url: str
    username: str
    excerpt: str
    likes: int
    replies: int
    has_image: bool
    posted_at: str | None
