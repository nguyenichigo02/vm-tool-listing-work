import Link from "next/link";
import type { WizardRetentionSnapshot } from "@/lib/wizard/retention-snapshot";

export function ArchivedWizardSummary({ snapshot }: { snapshot: WizardRetentionSnapshot }) {
  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Listing đã publish thành công</h2>
        <p className="mt-2 text-sm">
          Wizard đã hoàn tất hơn 30 ngày. Lịch sử và ảnh xem trước được giữ lại; ảnh gốc đã được
          dọn.
        </p>
      </div>
      {snapshot.listings.map((listing) => (
        <article key={listing.id} className="rounded-xl border p-4">
          <Link href={`/listings/${listing.id}`} className="font-semibold underline">
            {listing.title}
          </Link>
          <p className="mt-1 text-sm">
            Ngày publish:{" "}
            {new Date(listing.publishedAt).toLocaleDateString("vi-VN", {
              timeZone: "Asia/Ho_Chi_Minh",
            })}
          </p>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {listing.thumbnails.map((image) => (
              <figure key={`${image.path}-${image.colorName}`}>
                {/* The archive stores only small local images, never original artwork. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={`/api/files/${image.path.split("/").map(encodeURIComponent).join("/")}`}
                  alt={`${listing.title} · ${image.colorName} · ${image.viewPosition}`}
                  width={384}
                  height={384}
                  loading="lazy"
                  className="aspect-square w-full rounded-lg object-contain"
                />
                <figcaption className="mt-1 text-sm">{image.colorName}</figcaption>
              </figure>
            ))}
          </div>
        </article>
      ))}
    </section>
  );
}
