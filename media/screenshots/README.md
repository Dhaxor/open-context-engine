# Why these copies exist

The Marketplace and Open VSX pages of the VS Code extension, versions 0.9.0
and earlier, load their screenshots from this folder: those versions were
packaged with image URLs that leave out `extension/`. The originals are in
`extension/media/screenshots/`, and later versions load them from there.

Don't update these files. Delete the folder once a version after 0.9.0 is live
on both the Marketplace and Open VSX; from then on, only pages and installs of
the old versions would miss the images.
