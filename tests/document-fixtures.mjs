import { skillZip } from "./skill-fixture.mjs";
const rels=body=>`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
const rel=(id,type,target)=>`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
function office(main,kind,entries){
  return skillZip([
    {path:"[Content_Types].xml",content:`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${main}" ContentType="application/vnd.openxmlformats-officedocument.${kind}.main+xml"/></Types>`},
    {path:"_rels/.rels",content:rels(rel("rId1","officeDocument",main))},...entries,
  ]);
}
export function docx(padding=0){return office("word/document.xml","wordprocessingml.document",[
  {path:"word/document.xml",content:'<!--'+" ".repeat(padding)+'--><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>合同说明：中文文档内容。</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'},
]);}
export function xlsx(){return office("xl/workbook.xml","spreadsheetml.sheet",[
  {path:"xl/workbook.xml",content:'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算" sheetId="1" r:id="rId1"/></sheets></workbook>'},
  {path:"xl/_rels/workbook.xml.rels",content:rels(rel("rId1","worksheet","worksheets/sheet1.xml"))},
  {path:"xl/worksheets/sheet1.xml",content:'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>金额</t></is></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>'},
]);}
export function pptx(){return office("ppt/presentation.xml","presentationml.presentation",[
  {path:"ppt/presentation.xml",content:'<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'},
  {path:"ppt/_rels/presentation.xml.rels",content:rels(rel("rId1","slide","slides/slide1.xml"))},
  {path:"ppt/slides/slide1.xml",content:'<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>演示结论：金额42</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'},
]);}
export function pdf(imageOnly=false){
  const stream=imageOnly?"q 40 0 0 40 10 10 cm /Im1 Do Q":"BT /F1 16 Tf 50 700 Td (DOCUMENT-EVIDENCE 42) Tj ET";
  const objects=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> ${imageOnly?"/XObject << /Im1 6 0 R >>":""} >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\nxxx\nendstream"];
  let result="%PDF-1.4\n";const offsets=[0];
  objects.forEach((obj,i)=>{offsets.push(Buffer.byteLength(result));result+=`${i+1} 0 obj\n${obj}\nendobj\n`;});
  const xref=Buffer.byteLength(result);
  result+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`+offsets.slice(1).map(n=>`${String(n).padStart(10,"0")} 00000 n \n`).join("");
  return Buffer.from(result+`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
