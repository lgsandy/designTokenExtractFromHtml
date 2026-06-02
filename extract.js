import fs from 'fs';
import path from 'path';
import { createAzure } from '@ai-sdk/azure';
import { generateObject } from 'ai';
import { z } from 'zod';
import * as cheerio from 'cheerio';
import { Command } from 'commander';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

// Initialize CLI parser
const program = new Command();
program
  .name('pharma-token-extractor')
  .description('Extract high-fidelity design tokens from pharma marketing emails using Azure OpenAI and Vercel AI SDK')
  .requiredOption('-i, --input <path>', 'Path to the input HTML email file')
  .option('-o, --output <path>', 'Path to write the extracted design tokens JSON file', './tokens.json')
  .parse(process.argv);

const options = program.opts();

// Resolve paths
const inputPath = path.resolve(options.input);
const outputPath = path.resolve(options.output);

// Helper function to clean up huge base64 images/embedded assets from HTML to save LLM context window tokens
function cleanHtmlContent(rawHtml) {
  const $ = cheerio.load(rawHtml);
  
  // Replace base64 img src with a placeholder
  $('img').each((_, elem) => {
    const src = $(elem).attr('src');
    if (src && src.startsWith('data:')) {
      $(elem).attr('src', '[base64-inline-image-removed]');
    }
  });

  // Replace base64 in background style attributes or general styles
  $('[style]').each((_, elem) => {
    let style = $(elem).attr('style');
    if (style && style.includes('data:')) {
      // Replace data URIs with a placeholder
      style = style.replace(/url\(['"]?data:[^'"]+['"]?\)/gi, "url('[base64-inline-asset-removed]')");
      $(elem).attr('style', style);
    }
  });

  return $.html();
}

async function run() {
  console.log('--------------------------------------------------');
  console.log('💊 Pharma Email Design Token Extractor');
  console.log('--------------------------------------------------');

  // Verify inputs
  if (!fs.existsSync(inputPath)) {
    console.error(`❌ Error: Input HTML file does not exist at path: ${inputPath}`);
    process.exit(1);
  }

  // Load and clean HTML
  console.log(`📁 Reading input HTML: ${inputPath}`);
  const rawHtml = fs.readFileSync(inputPath, 'utf-8');
  console.log('🧹 Cleaning HTML (stripping heavy base64 assets if any)...');
  const cleanedHtml = cleanHtmlContent(rawHtml);

  // Validate Azure OpenAI Environment Variables
  const resourceName = process.env.AZURE_RESOURCE_NAME;
  const apiKey = process.env.AZURE_API_KEY;
  const deploymentName = process.env.AZURE_DEPLOYMENT_NAME;
  const apiVersion = process.env.AZURE_API_VERSION;

  if (!resourceName || !apiKey || !deploymentName) {
    console.error('❌ Error: Missing Azure OpenAI configuration in environment.');
    console.error('Please configure your .env file with the following variables:');
    console.error('  AZURE_RESOURCE_NAME=your-azure-resource-name');
    console.error('  AZURE_API_KEY=your-api-key');
    console.error('  AZURE_DEPLOYMENT_NAME=your-chat-model-deployment-name');
    console.error('\nRefer to .env.example for details.');
    process.exit(1);
  }

  console.log('⚡ Initializing Azure OpenAI Provider...');
  const azure = createAzure({
    resourceName,
    apiKey,
    apiVersion: apiVersion || undefined,
  });

  const chatModel = azure(deploymentName);

  // Define Design Token Zod Schema
  console.log('📋 Compiling Zod Design Token Schema...');
  const DesignTokensSchema = z.object({
    meta: z.object({
      brandName: z.string().describe("Brand, product name, or generic drug name identified in the email"),
      therapeuticArea: z.string().optional().describe("Therapeutic area or indication target"),
      extractedAt: z.string().describe("ISO timestamp of extraction"),
    }),
    colors: z.object({
      primary: z.string().describe("Primary brand color (hex/rgb) used for headers/primary buttons"),
      secondary: z.string().describe("Secondary brand color used for accents or secondary items"),
      accent: z.string().describe("Accent or action color (often used for CTAs or link highlights)"),
      backgrounds: z.object({
        canvas: z.string().describe("Email outer background color (body background)"),
        container: z.string().describe("Main content container background color (inner wrap)"),
        header: z.string().describe("Header background color"),
        footer: z.string().describe("Footer/disclaimer background color"),
      }),
      text: z.object({
        primary: z.string().describe("Default text color for paragraphs and body"),
        secondary: z.string().describe("Subtext/muted text color"),
        inverse: z.string().describe("Text color on dark backgrounds (e.g. inside primary buttons)"),
        link: z.string().describe("Hyperlink color"),
      }),
      borders: z.string().describe("Default border color for dividers or container outlines"),
    }),
    typography: z.object({
      fontFamily: z.object({
        primary: z.string().describe("Primary font family used for body and main text"),
        headings: z.string().describe("Font family used for headings (may be the same as primary)"),
        fallback: z.string().describe("Web safe fallback font stack (e.g. Arial, sans-serif)"),
      }),
      headings: z.object({
        h1: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
        h2: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
        h3: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
      }),
      body: z.object({
        regular: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
        small: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
        disclaimer: z.object({ fontSize: z.string(), fontWeight: z.string(), lineHeight: z.string(), color: z.string() }),
      }),
    }),
    ctas: z.object({
      primary: z.object({
        backgroundColor: z.string().describe("Primary button background color"),
        textColor: z.string().describe("Primary button text color"),
        fontSize: z.string(),
        fontWeight: z.string(),
        borderRadius: z.string().describe("Border-radius (e.g. 4px, 20px)"),
        padding: z.string().describe("Internal padding (e.g. 12px 24px)"),
        border: z.string().optional().describe("Border style if applicable"),
        alignment: z.string().describe("Default layout alignment (e.g. center, left, full-width)"),
        textTransform: z.string().optional().describe("Text transform (uppercase, normal, etc.)"),
      }).describe("Tokens for primary call-to-action buttons"),
      secondary: z.object({
        backgroundColor: z.string().describe("Secondary button background color"),
        textColor: z.string().describe("Secondary button text color"),
        fontSize: z.string(),
        fontWeight: z.string(),
        borderRadius: z.string(),
        padding: z.string(),
        border: z.string().optional().describe("Border style (often an outline, e.g. 1px solid #color)"),
        alignment: z.string(),
        textTransform: z.string().optional(),
      }).describe("Tokens for secondary call-to-action buttons"),
      link: z.object({
        textColor: z.string(),
        fontSize: z.string(),
        fontWeight: z.string(),
        textDecoration: z.string().describe("Text decoration (e.g. underline, none)"),
        iconOrArrow: z.boolean().describe("Whether the link CTA uses an icon or arrow character (e.g., 'Learn More >')"),
      }).describe("Tokens for link-based CTAs"),
    }),
    layout: z.object({
      maxWidth: z.string().describe("Maximum width of the main container (e.g. 600px)"),
      containerPadding: z.string().describe("Internal container horizontal/vertical padding"),
      sectionSpacing: z.string().describe("Vertical spacing between major content modules"),
      dividerStyle: z.string().describe("Border or background style used for horizontal divider lines"),
    }),
    pharmaCompliance: z.object({
      piHeader: z.object({
        backgroundColor: z.string().describe("Background of the top sticky PI header bar if present"),
        textColor: z.string(),
        fontSize: z.string(),
        fontWeight: z.string(),
        padding: z.string(),
        links: z.object({
          textColor: z.string(),
          textDecoration: z.string(),
        }),
      }).optional().describe("Design tokens for the prominent Prescribing Information (PI) header"),
      isi: z.object({
        layoutType: z.string().describe("ISI display type (e.g. inline-bottom, scrollable-box, side-by-side)"),
        backgroundColor: z.string().describe("Important Safety Information background color"),
        textColor: z.string().describe("ISI body text color"),
        fontSize: z.string().describe("ISI font size (typically small, e.g. 11px)"),
        lineHeight: z.string(),
        padding: z.string().describe("ISI container padding"),
        border: z.string().describe("ISI border style (often a distinct outline)"),
        heading: z.object({
          fontSize: z.string(),
          fontWeight: z.string(),
          color: z.string(),
          textTransform: z.string().optional(),
        }).describe("ISI section title styling"),
      }).describe("Important Safety Information section styling"),
      references: z.object({
        fontSize: z.string().describe("Footnote reference text size (often 9px-11px)"),
        textColor: z.string(),
        lineHeight: z.string(),
        itemSpacing: z.string().describe("Vertical spacing between individual references"),
        markerStyle: z.string().describe("Styling of the reference markers/numbers (e.g., superscript, brackets)"),
      }).describe("Tokens for the bibliography/references footnotes"),
      adverseEventStatement: z.object({
        textColor: z.string(),
        fontSize: z.string(),
        lineHeight: z.string(),
        border: z.string().optional().describe("Optional border surrounding the AE reporting block"),
        padding: z.string().optional(),
      }).describe("Tokens for the FDA adverse event reporting statement block"),
    }),
  });

  console.log('🤖 Extracting design tokens via Azure OpenAI (using generateObject)...');
  console.log('(This runs with temperature: 0 for highly accurate, deterministic CSS values)');
  
  const startTime = Date.now();

  try {
    const response = await generateObject({
      model: chatModel,
      schema: DesignTokensSchema,
      temperature: 0,
      system: `You are an expert design system engineer and clinical email template developer.
Your task is to analyze the provided HTML pharma marketing email and extract its exact design tokens.

Carefully inspect the inline CSS styles (in style attributes), class names, and embedded <style> tags to retrieve:
1. Meta information (brand name, drug name, therapeutic area).
2. Exact colors (hex codes or RGB formats) for backgrounds, brand identity, text elements, and outlines.
3. Typography metrics: font families, fallback font stacks, and detailed hierarchies (font-size, font-weight, line-height, and color) for all headings, body types, CTAs, and legal disclaimers.
4. Button specs: padding, border-radius, background, borders, and margins for primary buttons, secondary outlined buttons, and link CTAs.
5. Layout dimensions: max-width of container, content padding, horizontal dividers, and section spacings.
6. Pharma Compliance Styles (crucial):
   - Prescribing Information (PI) header styling.
   - Important Safety Information (ISI) section backgrounds, headers, padding, borders, and body text rules.
   - Reference footnotes list item styling, font sizes, marker types, and spacings.
   - Adverse Event reporting block border, background, padding, and text properties.

Ensure that sizes are returned with their units (e.g., "14px", "600px", "1.5", "bold") exactly as specified or calculated from the HTML layout. Make reasonable, highly precise estimations when style elements are implicitly defined.`,
      prompt: `Please extract the design tokens from this cleaned HTML email:\n\n${cleanedHtml}`,
    });

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`✅ Success! Design tokens extracted in ${elapsed}s.`);
    
    // Inject metadata timestamp if not set accurately
    if (!response.object.meta.extractedAt || response.object.meta.extractedAt === '') {
      response.object.meta.extractedAt = new Date().toISOString();
    }

    console.log(`📝 Writing design tokens to output JSON: ${outputPath}`);
    fs.writeFileSync(outputPath, JSON.stringify(response.object, null, 2), 'utf-8');
    
    console.log('\n📊 Summary of Extracted Tokens:');
    console.log(`   • Brand Name: ${response.object.meta.brandName}`);
    console.log(`   • Therapeutic Area: ${response.object.meta.therapeuticArea || 'Not specified'}`);
    console.log(`   • Primary Brand Color: ${response.object.colors.primary}`);
    console.log(`   • Secondary Brand Color: ${response.object.colors.secondary}`);
    console.log(`   • Canvas Background: ${response.object.colors.backgrounds.canvas}`);
    console.log(`   • Container Width: ${response.object.layout.maxWidth}`);
    console.log(`   • Primary Button Text/Bg: ${response.object.ctas.primary.textColor} / ${response.object.ctas.primary.backgroundColor}`);
    console.log(`   • ISI Font Size / Bg: ${response.object.pharmaCompliance.isi.fontSize} / ${response.object.pharmaCompliance.isi.backgroundColor}`);
    console.log('--------------------------------------------------');
    console.log('🎉 Done!');

  } catch (error) {
    console.error('❌ Error during extraction:', error);
    process.exit(1);
  }
}

run();
