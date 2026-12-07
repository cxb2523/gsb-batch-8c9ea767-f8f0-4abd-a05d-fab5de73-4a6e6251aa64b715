## About Ours-Album

This is my first node.js full stack project. Using `react, redux, redux-thunk, express, redis and MongoDB`

In this project, you can see the beautifully image that fecth from Bing. After login (you can login with Google Acount)
you can create, edit, and like the image post, you can also add your comment in the post detail page

The client folder is frontend project and the server folder is backend project

## How to start the project

1. Clone this repo: `git clone https://github.com/Ligengxin96/Ours-Album.git`
2. In both clinet folder and server folder run: `yarn` or `npm install` to install dependencies
3. In both clinet folder and server folder run: `yarn start` or `npm start` to start the server in localhost

## Post image thumbnails

Images are uploaded as base64 data URLs. On upload the browser decodes the image and generates a
thumbnail before the post is submitted:

- the original aspect ratio is preserved and the longest edge is limited to `480px`;
- transparent images are painted on a white background first, then encoded as `JPEG` with quality `0.8`
  (otherwise transparent pixels become black);
- non-image files or decode failures keep the original image, show a visible warning and never block
  creating/updating the post.

Both the original (`selectedFile`) and the thumbnail (`thumbnailFile`) are persisted with the post.
The list cards and the "You might also like" strip render `thumbnailFile` (falling back to the original
for posts created before thumbnails existed), while the detail page keeps rendering the original

Editing a post without picking a new image keeps the stored thumbnail; picking a new image replaces
both fields together. Updating or deleting a post invalidates the same Redis keys as before (`-*`
covers every pagination/search list key, the post id covers the detail entry), so stale thumbnails
are not served.

### Local acceptance samples

```bash
node scripts/acceptance/run.js
```

The script needs no installed dependencies and covers transparent images, non-image files, editing
without re-selecting an image and the cache-invalidation scope.

## `2022-12-30` To `2026-12-06` Ours-Album repo traffic data

Total views data: `{ count: 2156, uniques: 615 }`

Total clones data: `{ count: 3895, uniques: 2664 }`



