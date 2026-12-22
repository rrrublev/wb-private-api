const Constants = require("./Constants");

const CDN_PHOTO_SIZES = new Map([
  ["min", "ms"],
  ["full", "fs"],
]);

class WBFeedback {
  constructor(feedback) {
    Object.assign(this, feedback);
    if (!Object.hasOwn(this, "wbUserDetails") && Object.hasOwn(this, "userDetails")) {
      this.wbUserDetails = this.userDetails;
    }
  }

  /**
   * Returns image URLs for the requested size.
   * @param {string} [size="min"]
   * @returns {string[]}
   */
  getPhotos(size = "min") {
    const field = `${size}SizeUri`;
    const cdnSize = CDN_PHOTO_SIZES.get(size);
    const photos = Array.isArray(this.photos) ? this.photos : [];
    return photos
      .map((photo) => {
        const legacyUri = photo?.[field];
        if (legacyUri) return Constants.URLS.IMAGES.FEEDBACK_BASE + legacyUri;
        if (!cdnSize || typeof photo?.key !== "string") return null;

        const match = /^(\d{1,2})\/([a-z0-9-]+)$/i.exec(photo.key);
        if (!match) return null;
        const [, shard, key] = match;
        return `https://feedback-${shard.padStart(2, "0")}.wbbasket.ru/${key}/${cdnSize}.webp`;
      })
      .filter(Boolean);
  }
}

module.exports = WBFeedback;
