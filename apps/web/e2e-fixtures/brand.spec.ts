import {test,expect} from '@playwright/test';
test('approved faceted brand has accessible names and compact optical sizing',async({page},testInfo)=>{
 await page.setViewportSize({width:1000,height:950});
 await page.goto('/e2e-fixtures/brand.html');
 const light=page.getByRole('region',{name:'Light brand'});
 await expect(light.getByRole('img')).toHaveCount(18);
 const small=light.locator('svg[width="24"]').last();
 await expect(small.locator('g')).toHaveAttribute('stroke-width','1.6');
 await expect(small.locator('path')).toHaveCount(3);
 await expect(small).toHaveAttribute('viewBox','0 0 32 34');
 // One colour in the whole mark: a second hue shows as blobs where the strokes overlap, and as a smudge in the centre at small sizes.
 const strokes=await page.evaluate(()=>[...document.querySelectorAll('svg[viewBox="0 0 32 34"]')].map(svg=>new Set([...svg.querySelectorAll('path')].map(p=>getComputedStyle(p).stroke)).size));
 expect(new Set(strokes)).toEqual(new Set([1]));
 await page.screenshot({path:testInfo.outputPath('brand-real-sizes.png'),fullPage:true});
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.evaluate(()=>document.documentElement.style.zoom='2');
 await page.screenshot({path:testInfo.outputPath('brand-200-percent.png'),fullPage:true});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(1000);
});
