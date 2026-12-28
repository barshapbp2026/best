                f.write(bm25_json)

            doc_titles = sorted({x["docTitle"] for x in part_entries if x.get("docTitle")})
            total_sections += len(part_entries)
            manifest_shards.append({
                "shardKey": f"{fid}{suffix}",
                "folderId": fid,
                "folderName": grp["folderName"],
                "file": shard_file,
                "bm25File": bm25_file,
                "docCount": len(doc_titles),
                "sectionCount": len(part_entries),
                "sizeBytes": len(shard_json.encode("utf-8")),
                "documentTitles": doc_titles,
            })

    manifest = {
        "version": src_manifest.get("contentHash") or f"offline_{total_sections}",
        "totalDocs": len(all_docs),
        "totalSections": total_sections,
        "shards": manifest_shards,
    }
    with open(os.path.join(OUT_DIR, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False)

    print(
        f"DONE! {len(manifest_shards)} shards | {len(all_docs)} docs | "
        f"{dafa_count} dafa/updafa + {extra_pdf_sections} pdf = {total_sections} sections"
    )

if __name__ == "__main__":
    main()
